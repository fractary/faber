/**
 * The facts in the record of a run that the real workflow-execute command and
 * the real eval runner wrote
 *
 * Plans come from the real plan builder. The steps are shell commands, and
 * sessions of a fake Agent SDK: no model is called.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import { getPlanPath, loadEvalSuite, runEvalSuite, setAgentSdkLoader } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createEvalCommand } from '../../eval.js';
import { createWorkflowExecuteCommand } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const HASH = /^sha256:[0-9a-f]{64}$/;

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const version = (folder: string): string => readJson(path.join(REPO_ROOT, folder, 'package.json')).version;
const VERSIONS = { sdk_version: version('sdk/js'), cli_version: version('cli') };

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

describe('the facts in the record of a run', () => {
  const originalCwd = process.cwd();
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-cli-facts-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: root });
    process.chdir(root);
    jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The name of whoever runs the tests is never used
    jest.spyOn(os, 'userInfo').mockReturnValue({ username: 'jdoe' } as ReturnType<typeof os.userInfo>);
  });

  afterEach(() => {
    setAgentSdkLoader(undefined);
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Build a plan for a workflow, and write it where workflow-plan does */
  async function writePlan(workflow: { id: string; [field: string]: unknown }): Promise<string> {
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, `${workflow.id}.json`), JSON.stringify(workflow));
    const plan = await new AnthropicClient({}).generatePlan({
      workflow: workflow.id,
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    return planPath;
  }

  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });

  /** The record of the plan's one run */
  function record(planPath: string) {
    const [file, ...others] = fs.readdirSync(path.dirname(planPath)).filter((name) => name.startsWith('state-'));
    expect(others).toEqual([]);
    return readRecord(
      path.join(path.dirname(planPath), file),
      path.join(path.dirname(planPath), file.slice('state-'.length, -'.json'.length), 'events.jsonl'),
    );
  }

  it('name the versions, the workflow and each step of a run with shell steps', async () => {
    fs.mkdirSync(path.join(root, '.fractary', 'faber', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.fractary', 'faber', 'workflows', 'base.json'), JSON.stringify({ id: 'base', phases: {} }));
    const planPath = await writePlan({
      id: 'facts',
      extends: 'base',
      phases: {
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] },
        evaluate: { enabled: true, steps: [{ id: 'test', name: 'Test', prompt: '!test -e fixed', role: 'validator' }] },
      },
    });
    await execute(planPath);
    fs.writeFileSync(path.join(root, 'fixed'), '');
    await execute(planPath, '--resume', record(planPath).state.run_id);

    const { state, events } = record(planPath);
    const facts = { ...VERSIONS, inheritance_chain: ['facts', 'base'], workflow_hash: expect.stringMatching(HASH) };
    expect(events[0]).toMatchObject({ type: 'workflow_start', metadata: facts });
    const resumed = events.find((event) => event.type === 'workflow_resumed');
    expect(resumed.metadata).toEqual(events[0].metadata);

    const compile = { role: 'maker', kind: 'shell', provider: 'command' };
    const test = { role: 'validator', kind: 'shell', provider: 'command' };
    expect(events.filter((event) => event.type === 'step_start').map((event) => event.metadata)).toEqual([
      { attempt: 1, ...compile }, { attempt: 1, ...test }, { attempt: 2, ...test },
    ]);
    expect(state.phases.build.steps.compile).toMatchObject(compile);
    expect(state.phases.evaluate.steps.test).toMatchObject(test);
  });

  it('show another hash when the plan\'s workflow changed between two runs', async () => {
    const planPath = await writePlan({
      id: 'changes', phases: { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!test -e fixed' }] } },
    });
    await execute(planPath);
    const plan = readJson(planPath);
    plan.workflow.phases.build.steps[0].prompt = '!true';
    fs.writeFileSync(planPath, JSON.stringify(plan));
    await execute(planPath, '--resume', record(planPath).state.run_id);

    const hashes = record(planPath).events.filter((event) => event.type.startsWith('workflow_') && event.status === 'started')
      .map((event) => event.metadata.workflow_hash);
    expect(hashes).toEqual([expect.stringMatching(HASH), expect.stringMatching(HASH)]);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('have the hash of the planned workflow, whatever options the run has', async () => {
    const planPath = await writePlan({
      id: 'options', phases: { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!test -e fixed' }] } },
    });
    await execute(planPath);
    const runId = record(planPath).state.run_id;
    await execute(planPath, '--resume', runId, '--model', 'claude-opus-4-8');
    await execute(planPath, '--resume', runId, '--model', 'claude-opus-4-8', '--harness', 'api');
    const hashes = record(planPath).events.filter((event) => event.status === 'started' && event.type.startsWith('workflow_'))
      .map((event) => event.metadata.workflow_hash);
    expect(hashes).toHaveLength(3);
    expect(hashes[0]).toMatch(HASH);
    expect(new Set(hashes).size).toBe(1);
  });

  it('have one hash for a workflow that the command and an eval trial ran', async () => {
    const workflow = {
      id: 'shared', executor: { provider: 'claude-agent' }, phase_executors: { build: { provider: 'claude-agent' } },
      phases: { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] } },
    };
    const planPath = await writePlan(workflow);
    await execute(planPath);
    const evalHash = async (content: unknown, name: string): Promise<string> => {
      const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'), ['greet']);
      const folder = path.join(root, name);
      const workflows = path.join(folder, 'repo', '.fractary', 'faber', 'workflows');
      fs.mkdirSync(workflows, { recursive: true });
      fs.writeFileSync(path.join(workflows, 'shared.json'), JSON.stringify(content));
      suite.tasks[0].repo = { dir: path.join(folder, 'repo') };
      suite.tasks[0].workflow = 'shared';
      const { trials } = await runEvalSuite(suite, { trials: 1, outputDir: path.join(folder, 'results'), workDir: path.join(folder, 'work') });
      const dir = trials[0].artifacts_dir ?? '';
      return readRecord(path.join(dir, 'state.json'), path.join(dir, 'events.jsonl')).events[0].metadata.workflow_hash;
    };
    const hash = record(planPath).events[0].metadata.workflow_hash;
    expect(hash).toMatch(HASH);
    expect(await evalHash(workflow, 'same')).toBe(hash);
    workflow.phases.build.steps[0].prompt = '!true again';
    expect(await evalHash(workflow, 'changed')).not.toBe(hash);
  }, 60_000);

  it('name the model, the session and what it was given and loaded for an agent step', async () => {
    const sessions: string[] = [];
    setAgentSdkLoader(() => Promise.resolve({
      query: ({ options }: { options: { sessionId: string } }) => {
        sessions.push(options.sessionId);
        return (async function* () {
          yield { type: 'system', subtype: 'init', claude_code_version: '2.1.328', model: 'claude-opus-4-8', plugins: [{ name: 'acme-pack', path: root }], skills: ['tidy'] };
          yield { type: 'result', subtype: 'success', result: '{"status":"success","message":"m"}' };
        })();
      },
    }));
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Use tabs.\n');
    const planPath = await writePlan({
      id: 'agent', phases: { build: { enabled: true, steps: [{ id: 'implement', name: 'Implement', prompt: '/acme-pack:build', model: 'claude-opus-4-8' }] } },
    });
    await execute(planPath, '--json');

    const { state, events, text } = record(planPath);
    const facts = {
      role: 'maker', kind: 'agent', harness: 'claude-code', provider: 'claude-agent', model: 'claude-opus-4-8', session_id: sessions[0],
      given: { command: { name: 'acme-pack:build', hash: null }, context_files: [{ path: 'CLAUDE.md', hash: expect.stringMatching(HASH) }] },
    };
    expect(sessions).toEqual([expect.any(String)]);
    expect(events.find((event) => event.type === 'step_start').metadata).toEqual({ attempt: 1, ...facts });
    expect(state.phases.build.steps.implement).toMatchObject(facts);
    expect(events.find((event) => event.type === 'step_complete').metadata.loaded).toEqual({
      harness_version: '2.1.328', model: 'claude-opus-4-8', plugins: [{ name: 'acme-pack', version: null, commit: null }], skills: ['tidy'],
    });
    expect(text).not.toContain(root);
  });

  describe('about an approval', () => {
    /** Run a workflow up to its approval, and approve it */
    async function approve(config?: string) {
      const planPath = await writePlan({
        id: 'waits',
        phases: { release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: '!true' }] } },
        autonomy: { level: 'guarded', require_approval_for: ['ship'] },
      });
      if (config !== undefined) fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), config);
      await execute(planPath);
      await execute(planPath, '--resume', record(planPath).state.run_id, '--approve', 'ship');
      const written = record(planPath);
      expect(written.state.status).toBe('completed');
      expect(written.state.phases.release.steps.ship.approved_at).toBeDefined();
      return written;
    }

    it.each([
      ['no config', undefined],
      ['a config that does not set it', 'faber:\n  runs:\n    path: .fractary/faber/runs\n'],
      ['the setting on', 'faber:\n  runs:\n    approver_name: true\n'],
    ])('name who approved with %s, and only there', async (_config, config) => {
      const { state, events } = await approve(config);
      expect(state.phases.release.steps.ship.approved_by).toBe('jdoe');
      expect(events.filter((event) => 'user' in event).map((event) => [event.type, event.user])).toEqual([['approval_granted', 'jdoe']]);
    });

    it.each([
      ['the setting off', 'faber:\n  runs:\n    approver_name: false\n'],
      ['the setting off in a config of the old format', 'faber:\n  workflow:\n    config_path: w\n  runs:\n    approver_name: false\n'],
      ['a setting that is no boolean', 'faber:\n  runs:\n    approver_name: "no"\n'],
      ['a config that cannot be read', 'faber: [\n'],
    ])('name nobody with %s', async (_config, config) => {
      const { state, events, text } = await approve(config);
      expect(state.phases.release.steps.ship).not.toHaveProperty('approved_by');
      expect(events.some((event) => 'user' in event)).toBe(false);
      expect(text).not.toContain('jdoe');
    });

    describe('in a linked worktree', () => {
      const OFF = 'faber:\n  runs:\n    approver_name: false\n';
      const configure = (dir: string, config: string) => {
        fs.mkdirSync(path.join(dir, '.fractary'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.fractary', 'config.yaml'), config);
      };

      /** Approve a step of a plan in a linked worktree that has no config. `cwd` is where the command starts */
      async function approveInWorktree(prepare: (worktree: string) => string | void) {
        const git = (...args: string[]) =>
          execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
        const planPath = await writePlan({
          id: 'waits',
          phases: { release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: '!true' }] } },
          autonomy: { level: 'guarded', require_approval_for: ['ship'] },
        });
        git('commit', '-q', '--allow-empty', '-m', 'Start');
        const worktree = path.join(root, '.claude', 'worktrees', 'one');
        git('worktree', 'add', '-q', worktree, '-b', 'one');
        const copy = path.join(worktree, path.relative(root, planPath));
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.copyFileSync(planPath, copy);
        process.chdir(prepare(worktree) ?? worktree);
        await execute(copy);
        await execute(copy, '--resume', record(copy).state.run_id, '--approve', 'ship');
        const { state, text } = record(copy);
        expect(state.status).toBe('completed');
        return { name: state.phases.release.steps.ship.approved_by, text };
      }

      it('name who approved when no config says anything', async () => {
        expect((await approveInWorktree(() => undefined)).name).toBe('jdoe');
      });

      it.each<[string, (worktree: string) => string | void]>([
        ['the main checkout\'s config says so', () => configure(root, OFF)],
        ['the main checkout\'s config says so and the worktree\'s says otherwise', (worktree) => {
          configure(root, OFF);
          configure(worktree, 'faber:\n  runs:\n    approver_name: true\n');
        }],
        ['the main checkout\'s config cannot be read', () => configure(root, 'faber: [\n')],
        ['the main checkout\'s config is a link to nothing', () => fs.symlinkSync('missing.yaml', path.join(root, '.fractary', 'config.yaml'))],
        ['the config where the command starts says so', () => {
          const other = path.join(root, 'other');
          configure(other, OFF);
          return other;
        }],
      ])('name nobody when %s', async (_what, prepare) => {
        const { name, text } = await approveInWorktree(prepare);
        expect(name).toBeUndefined();
        expect(text).not.toContain('jdoe');
      });
    });

    it.each(['Jane <b>Doe</b>', 'ACME\\jdoe', '/home/jdoe', `j${'d'.repeat(64)}`])('leave out a name that is not in the form, and say so: %s', async (username) => {
      jest.mocked(os.userInfo).mockReturnValue({ username } as ReturnType<typeof os.userInfo>);
      const { events, text } = await approve();
      expect(text).not.toContain(JSON.stringify(username).slice(1, -1));
      expect(events.filter((event) => event.type === 'warning').map(({ step, metadata }) => ({ step, metadata })))
        .toEqual([{ step: 'ship', metadata: { code: 'fact_not_written', field: 'user' } }]);
    });

    it('are complete when the system has no name for the user', async () => {
      jest.mocked(os.userInfo).mockImplementation(() => { throw new Error('no passwd entry'); });
      const { state, events } = await approve();
      expect(state.phases.release.steps.ship).not.toHaveProperty('approved_by');
      expect(events.some((event) => event.type === 'warning' || 'user' in event)).toBe(false);
    });
  });

  it('name the pack of an eval trial', async () => {
    const pack = path.join(root, 'pack-folder');
    fs.mkdirSync(path.join(pack, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pack, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme-pack', version: '1.2.3' }));
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'), ['greet']);
    suite.tasks[0].plugins = [pack];
    const { trials } = await runEvalSuite(suite, { trials: 1, outputDir: path.join(root, 'results'), workDir: path.join(root, 'work') });

    const dir = trials[0].artifacts_dir ?? '';
    const { state, events, text } = readRecord(path.join(dir, 'state.json'), path.join(dir, 'events.jsonl'));
    expect(events[0].metadata).toMatchObject({
      sdk_version: VERSIONS.sdk_version, cli_version: null, workflow_hash: expect.stringMatching(HASH), inheritance_chain: ['fixture-solve'],
      plugins: [{ name: 'acme-pack', version: '1.2.3', commit: null }],
    });
    const started = events.filter((event) => event.type === 'step_start');
    expect(started.length).toBeGreaterThan(0);
    for (const { phase, step, metadata } of started) {
      expect(metadata).toMatchObject({ role: 'maker', kind: 'shell', provider: 'command' });
      expect(state.phases[phase].steps[step]).toMatchObject({ role: 'maker', kind: 'shell', provider: 'command' });
    }
    expect(text).not.toContain('pack-folder');
  }, 60_000);

  it('name the CLI when its eval command ran the trial', async () => {
    const output = path.join(root, 'results');
    await createEvalCommand().parseAsync(
      ['run', path.join(REPO_ROOT, 'evals', 'fixtures'), '--task', 'greet', '--trials', '1', '--output', output, '--json'], { from: 'user' },
    );
    const dir = path.join(output, 'greet', 'trial-1');
    expect(readRecord(path.join(dir, 'state.json'), path.join(dir, 'events.jsonl')).events[0].metadata).toMatchObject(VERSIONS);
  }, 60_000);
});
