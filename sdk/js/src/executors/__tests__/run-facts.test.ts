/**
 * @fractary/faber - Run Facts Tests
 *
 * What a run's record says about the run and its steps: what ran each step,
 * what the step was given, and what its session loaded. Agent steps run in a
 * fake Agent SDK: no model is called.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { WorkflowExecutor } from '../workflow-executor.js';
import type { WorkflowExecuteOptions, WorkflowExecuteResult } from '../workflow-executor.js';
import { ExecutorRegistry } from '../registry.js';
import { setAgentSdkLoader } from '../providers/claude-agent.js';
import type { ExecutorResult } from '../types.js';
import { RunStateStore } from '../../state/run-state.js';
import { getSdkVersion } from '../../version.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MARKER = 'purple-walrus';
const FREE_TEXT = `Tell <b>${MARKER}</b> that it passed`;

const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf-8' }).trim();

describe('the facts in the record of a run', () => {
  let dir: string;
  let root: string;
  let pack: string;
  let packCommit: string;
  let planDir: string;
  let workflow: any;
  /** The options and prompt of each session */
  let sessions: any[];
  /** What the next sessions report at their start. Without it they report nothing */
  let init: Record<string, unknown> | undefined;
  /** The response blocks' statuses, in order; `success` when there is none left */
  let statuses: string[];

  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-facts-')));
    root = path.join(dir, 'root');
    pack = path.join(dir, 'packs', 'pack-folder');
    planDir = path.join(root, '.fractary', 'faber', 'runs', 'acme-widgets-7');
    write(path.join(root, 'CLAUDE.md'), 'Use tabs.\n');
    write(path.join(root, '.claude', 'settings.json'), '{}\n');
    write(path.join(root, '.claude', 'commands', 'tidy.md'), 'Tidy up.\n');
    git(root, 'init', '-q', '-b', 'main');

    write(path.join(pack, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme-pack', version: '1.2.3' }));
    write(path.join(pack, 'commands', 'build.md'), 'Build it.\n');
    write(path.join(pack, 'skills', 'review', 'SKILL.md'), 'Review it.\n');
    git(pack, 'init', '-q', '-b', 'main');
    git(pack, 'add', '-A');
    git(pack, 'commit', '-q', '-m', 'The pack');
    packCommit = git(pack, 'rev-parse', 'HEAD');

    const disabled = { enabled: false, steps: [] };
    workflow = {
      phases: {
        frame: disabled,
        architect: disabled,
        build: { enabled: true, steps: [{ id: 'code', name: 'Code', prompt: '/acme-pack:build {work_id}', model: 'claude-sonnet-5' }] },
        evaluate: disabled,
        release: disabled,
      },
    };

    sessions = [];
    statuses = [];
    init = undefined;
    setAgentSdkLoader(() => Promise.resolve({
      query: ({ prompt, options }: { prompt: string; options: Record<string, unknown> }) => {
        sessions.push({ prompt, ...options });
        const block = { status: statuses.shift() ?? 'success', message: 'm', errors: ['e'] };
        return (async function* (): AsyncGenerator<Record<string, unknown>> {
          if (init) yield { type: 'system', subtype: 'init', ...init };
          yield { type: 'result', subtype: 'success', result: JSON.stringify(block), total_cost_usd: 0.1 };
        })();
      },
    }));
  });

  afterEach(() => {
    setAgentSdkLoader(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const newRun = (): RunStateStore =>
    RunStateStore.create(planDir, { planId: 'acme-widgets-7', workId: '7', workflowId: 'default', phases: workflow.phases });
  const run = (runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> =>
    new WorkflowExecutor(ExecutorRegistry.createDefault()).execute(workflow, { workId: '7', workingDirectory: root, runState, ...options });
  const events = (runState: RunStateStore): any[] =>
    fs.readFileSync(runState.eventsPath, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const ofType = (runState: RunStateStore, type: string): any[] => events(runState).filter((event) => event.type === type);
  const savedStep = (runState: RunStateStore, phase = 'build', step = 'code'): any =>
    JSON.parse(fs.readFileSync(runState.statePath, 'utf-8')).phases[phase].steps[step];
  /** Both committed files as text */
  const committed = (runState: RunStateStore): string =>
    fs.readFileSync(runState.statePath, 'utf-8') + fs.readFileSync(runState.eventsPath, 'utf-8');
  const warnings = (runState: RunStateStore): any[] => ofType(runState, 'warning').map((event) => [event.metadata.code, event.metadata.field, event.step]);

  describe('of the run', () => {
    it('name the SDK, the plugins the runner passes, the chain and the hash of the workflow', async () => {
      workflow.inheritance_chain = ['default', 'faber@fractary-faber:core'];
      const runState = newRun();
      await run(runState, { plugins: [pack] });
      expect(events(runState)[0]).toMatchObject({
        type: 'workflow_start',
        metadata: {
          sdk_version: getSdkVersion(),
          cli_version: null,
          plugins: [{ name: 'acme-pack', version: '1.2.3', commit: packCommit }],
          inheritance_chain: ['default', 'faber@fractary-faber:core'],
          workflow_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        },
      });
      expect(events(runState)[0].metadata.plugins[0]).not.toHaveProperty('modified');
      expect(committed(runState)).not.toContain('pack-folder');
    });

    it('say that a plugin has uncommitted changes, and what is not known of one that is no plugin', async () => {
      write(path.join(pack, 'commands', 'build.md'), 'Build it better.\n');
      const empty = path.join(dir, 'empty');
      fs.mkdirSync(empty);
      const runState = newRun();
      await run(runState, { plugins: [pack, empty, path.join(dir, 'missing')] });
      const unknown = { name: null, version: null, commit: null };
      expect(events(runState)[0].metadata.plugins).toEqual([
        { name: 'acme-pack', version: '1.2.3', commit: packCommit, modified: true }, unknown, unknown,
      ]);
      expect(warnings(runState)).toEqual([]);
    });

    it('name no commit of a repository that does not hold the plugin', async () => {
      const ignored = path.join(pack, 'vendor', 'other');
      write(path.join(ignored, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'other' }));
      const runState = newRun();
      await run(runState, { plugins: [ignored] });
      expect(events(runState)[0].metadata.plugins).toMatchObject([{ name: 'other', version: null, commit: null }]);
    });

    it('are null, and not none, when the runner does not know them', async () => {
      const runState = newRun();
      await run(runState);
      expect(events(runState)[0].metadata).toMatchObject({ cli_version: null, plugins: null, inheritance_chain: null });
    });

    it('are written again on a resume, with another hash when the workflow changed', async () => {
      statuses = ['failure'];
      const runState = newRun();
      await run(runState);
      await run(RunStateStore.load(planDir, runState.runId));
      workflow.phases.build.steps[0].model = 'claude-opus-4-8';
      fs.writeFileSync(runState.statePath, JSON.stringify({ ...runState.state }));
      await run(RunStateStore.load(planDir, runState.runId));

      const [started] = ofType(runState, 'workflow_start');
      const [same, changed] = ofType(runState, 'workflow_resumed');
      expect(same.metadata).toEqual(started.metadata);
      expect(changed.metadata.workflow_hash).toMatch(/^sha256:/);
      expect(changed.metadata.workflow_hash).not.toBe(started.metadata.workflow_hash);
    });

    it('give one hash to a workflow whose keys are in another order', async () => {
      const first = newRun();
      await run(first);
      const reversed = (value: any): any => {
        if (Array.isArray(value)) return value.map(reversed);
        if (typeof value !== 'object' || value === null) return value;
        return Object.fromEntries(Object.entries(value).reverse().map(([key, each]) => [key, reversed(each)]));
      };
      workflow = reversed(workflow);
      const second = newRun();
      await run(second);
      expect(events(second)[0].metadata.workflow_hash).toMatch(/^sha256:/);
      expect(events(second)[0].metadata.workflow_hash).toBe(events(first)[0].metadata.workflow_hash);
    });
  });

  describe('of a step', () => {
    it('say what ran it and what it was given, the same in the event and in the state file', async () => {
      workflow.phases.build.steps[0].role = 'validator';
      const runState = newRun();
      await run(runState, { plugins: [pack], settings: path.join(root, 'trial', 'settings.json') });

      const [{ metadata: { attempt, ...facts } }] = ofType(runState, 'step_start');
      expect(attempt).toBe(1);
      expect(facts).toEqual({
        role: 'validator',
        kind: 'agent',
        harness: 'claude-code',
        provider: 'claude-agent',
        model: 'claude-sonnet-5',
        session_id: expect.stringMatching(UUID),
        given: {
          command: { name: 'acme-pack:build', hash: sha256('Build it.\n') },
          context_files: [
            { path: 'CLAUDE.md', hash: sha256('Use tabs.\n') },
            { path: '.claude/settings.json', hash: sha256('{}\n') },
            { path: 'trial/settings.json', hash: null },
          ],
        },
      });
      expect(savedStep(runState)).toMatchObject(facts);
      expect(sessions.map((session) => session.sessionId)).toEqual([facts.session_id]);
    });

    it('name the model the session is asked for, also when the workflow names none', async () => {
      delete workflow.phases.build.steps[0].model;
      const runState = newRun();
      await run(runState);
      expect(ofType(runState, 'step_start')[0].metadata.model).toBe(sessions[0].model);
      expect(sessions[0].model).toMatch(/^claude-/);
    });

    it('have a new session ID for every attempt, and none for the on_failure handler', async () => {
      workflow.phases.build.max_retries = 1;
      workflow.result_handling = { on_failure: '/debug' };
      statuses = ['failure'];
      const runState = newRun();
      await run(runState);
      const ids = ofType(runState, 'step_start').map((event) => event.metadata.session_id);
      // The step's session, then its handler's: a session ID cannot be used twice
      expect(sessions.map((session) => session.sessionId)).toEqual([ids[0], undefined]);

      await run(RunStateStore.load(planDir, runState.runId));
      const second = ofType(runState, 'step_start')[1].metadata.session_id;
      expect(second).toMatch(UUID);
      expect(second).not.toBe(ids[0]);
      expect(sessions.at(-1).sessionId).toBe(second);
      expect(savedStep(runState).session_id).toBe(second);
    });

    it.each<[string, string, unknown]>([
      ['a skill of a plugin', '/acme-pack:review', { name: 'acme-pack:review', hash: sha256('Review it.\n') }],
      ['a command of the project', '/tidy now', { name: 'tidy', hash: sha256('Tidy up.\n') }],
      ['a command that the runner does not find', '/acme-pack:deploy', { name: 'acme-pack:deploy', hash: null }],
      ['a command of a plugin that the runner does not pass', '/other:build', { name: 'other:build', hash: null }],
      ['prose', 'Build it with /acme-pack:build', null],
    ])('name %s', async (_what, prompt, command) => {
      workflow.phases.build.steps[0].prompt = prompt;
      const runState = newRun();
      await run(runState, { plugins: [pack] });
      expect(ofType(runState, 'step_start')[0].metadata.given.command).toEqual(command);
      expect(savedStep(runState).given.command).toEqual(command);
      expect(warnings(runState)).toEqual([]);
    });

    it('name a settings file outside the run\'s root without its path', async () => {
      const settings = path.join(dir, 'suite-folder', 'settings.json');
      write(settings, '{"a":1}\n');
      const runState = newRun();
      await run(runState, { settings });
      expect(savedStep(runState).given.context_files.at(-1)).toEqual({ path: null, name: 'run_settings', hash: sha256('{"a":1}\n') });
      expect(committed(runState)).not.toContain('suite-folder');
    });

    it('do not say that a session loaded nothing when the runner can name nothing', async () => {
      fs.rmSync(path.join(root, 'CLAUDE.md'));
      fs.rmSync(path.join(root, '.claude'), { recursive: true });
      const runState = newRun();
      await run(runState);
      expect(savedStep(runState).given.context_files).toBeNull();
    });

    it('of a shell command name no harness, model, session or given', async () => {
      workflow.phases.build.steps[0] = { id: 'code', name: 'Code', prompt: '!true', model: 'claude-sonnet-5' };
      const runState = newRun();
      await run(runState);
      const facts = { role: 'maker', kind: 'shell', provider: 'command' };
      expect(ofType(runState, 'step_start')[0].metadata).toEqual({ attempt: 1, ...facts });
      const { role, kind, harness, provider, model, session_id, given } = savedStep(runState);
      expect({ role, kind, harness, provider, model, session_id, given }).toEqual(facts);
      expect(ofType(runState, 'step_complete').at(-1).metadata).not.toHaveProperty('loaded');
    });

    it('of a step on a plain API say that it got no files, and name the model that is really asked for', async () => {
      const key = process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      try {
        workflow.phases.build.steps[0] = { id: 'code', name: 'Code', prompt: 'Summarize it', harness: 'api' };
        const runState = newRun();
        await run(runState);
        const { metadata } = ofType(runState, 'step_start')[0];
        expect(metadata).toMatchObject({ kind: 'agent', harness: 'api', provider: 'claude', given: { command: null, context_files: [] } });
        // Without a key the executor stops before it calls the API
        expect(metadata.model).toMatch(/^claude-/);
        expect(metadata).not.toHaveProperty('session_id');
        expect(savedStep(runState)).not.toHaveProperty('session_id');
      } finally {
        if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
      }
    });

    it('do not keep what an earlier attempt said', async () => {
      const agentStep = workflow.phases.build.steps[0];
      statuses = ['failure'];
      const runState = newRun();
      await run(runState);
      expect(savedStep(runState)).toHaveProperty('session_id');
      workflow.phases.build.steps[0] = { ...agentStep, prompt: '!true' };
      await run(RunStateStore.load(planDir, runState.runId));
      const { attempts, kind, harness, model, session_id, given } = savedStep(runState);
      expect({ attempts, kind, harness, model, session_id, given }).toEqual({ attempts: 2, kind: 'shell' });
    });

    it('name an executor that says nothing of its sessions, and leave the rest unknown', async () => {
      const registry = new ExecutorRegistry();
      registry.register('claude-agent', () => ({
        provider: 'claude-agent',
        execute: (): Promise<ExecutorResult> => Promise.resolve({ output: '{"status":"success","message":"m"}', status: 'success', metadata: { provider: 'x', duration_ms: 1 } }),
        validate: (): Promise<{ valid: boolean }> => Promise.resolve({ valid: true }),
      }));
      const runState = newRun();
      await new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState });
      const { metadata } = ofType(runState, 'step_start')[0];
      expect(metadata).toMatchObject({ provider: 'claude-agent', model: null, given: { context_files: null } });
      expect(metadata).not.toHaveProperty('session_id');
    });
  });

  describe('of what a session loaded', () => {
    it('name the harness, model, plugins and skills on the end of the attempt only', async () => {
      init = {
        claude_code_version: '2.1.328',
        model: 'claude-sonnet-5',
        cwd: root,
        apiKeySource: 'user',
        skills: ['tidy', 'acme-pack:review'],
        plugins: [{ name: 'acme-pack', path: pack, version: '1.2.3' }, { name: 'extra', path: path.join(dir, 'missing') }],
      };
      const runState = newRun();
      const result = await run(runState);
      expect(ofType(runState, 'step_complete').at(-1).metadata.loaded).toEqual({
        harness_version: '2.1.328',
        model: 'claude-sonnet-5',
        plugins: [{ name: 'acme-pack', version: '1.2.3', commit: packCommit }, { name: 'extra', version: null, commit: null }],
        skills: ['tidy', 'acme-pack:review'],
      });
      expect(savedStep(runState)).not.toHaveProperty('loaded');
      expect(committed(runState)).not.toContain('pack-folder');
      expect(committed(runState)).not.toContain('apiKeySource');
      // The command prints this with --json
      expect(JSON.stringify(result)).not.toContain('pack-folder');
    });

    it('are on a failed attempt too, and absent when the session reported nothing', async () => {
      init = { claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: [], plugins: [] };
      statuses = ['failure'];
      const failed = newRun();
      await run(failed);
      expect(ofType(failed, 'step_error')[0].metadata.loaded)
        .toEqual({ harness_version: '2.1.328', model: 'claude-sonnet-5', plugins: [], skills: [] });

      init = undefined;
      await run(RunStateStore.load(planDir, failed.runId));
      expect(ofType(failed, 'step_complete').at(-1).metadata).not.toHaveProperty('loaded');
    });
  });

  describe('that are free text', () => {
    it('reach neither file from a session, and the run says which fields it left out', async () => {
      init = {
        claude_code_version: FREE_TEXT,
        model: FREE_TEXT,
        skills: ['tidy', FREE_TEXT, `/home/${MARKER}/skill`],
        plugins: [{ name: FREE_TEXT, path: pack, version: FREE_TEXT }],
      };
      const runState = newRun();
      const result = await run(runState);
      expect(ofType(runState, 'step_complete').at(-1).metadata.loaded).toEqual({
        harness_version: null, model: null, plugins: [{ name: null, version: null, commit: packCommit }], skills: ['tidy', null, null],
      });
      expect(committed(runState) + JSON.stringify(result.warnings)).not.toContain(MARKER);
      expect(warnings(runState)).toEqual([
        ['fact_not_written', 'loaded.harness_version', 'code'],
        ['fact_not_written', 'loaded.model', 'code'],
        ['fact_not_written', 'loaded.plugins.name', 'code'],
        ['fact_not_written', 'loaded.plugins.version', 'code'],
        ['fact_not_written', 'loaded.skills', 'code'],
      ]);
      expect(result.warnings).toHaveLength(5);
    });

    it('reach neither file from the workflow or a plugin', async () => {
      write(path.join(pack, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: FREE_TEXT, version: `1.0 ${MARKER}` }));
      const step = { id: 'code', name: 'Code', prompt: `/${MARKER}<b>`, model: FREE_TEXT, harness: FREE_TEXT, role: FREE_TEXT };
      workflow.phases.build.steps = [step, { ...step, id: 'again' }];
      workflow.inheritance_chain = ['default', FREE_TEXT];
      const runState = newRun();
      await run(runState, { plugins: [pack], settings: path.join(root, FREE_TEXT, 'settings.json') });

      expect(events(runState)[0].metadata).toMatchObject({
        plugins: [{ name: null, version: null, commit: packCommit, modified: true }],
        inheritance_chain: ['default', null],
      });
      expect(savedStep(runState)).toMatchObject({
        role: 'maker', harness: null, model: null, given: { command: null, context_files: expect.arrayContaining([{ path: null, name: 'run_settings', hash: null }]) },
      });
      expect(committed(runState)).not.toContain(MARKER);
      // Once for each field, on the first step it was left out of
      expect(warnings(runState)).toEqual([
        ['fact_not_written', 'plugins.name', undefined],
        ['fact_not_written', 'plugins.version', undefined],
        ['fact_not_written', 'inheritance_chain', undefined],
        ['fact_not_written', 'harness', 'code'],
        ['fact_not_written', 'model', 'code'],
        ['fact_not_written', 'given.command', 'code'],
        ['fact_not_written', 'given.context_files', 'code'],
      ]);
    });

    it('are left out of a list that is too long', async () => {
      init = { claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: Array.from({ length: 501 }, (_each, i) => `skill-${i}`), plugins: [] };
      const runState = newRun();
      await run(runState);
      expect(ofType(runState, 'step_complete').at(-1).metadata.loaded.skills).toHaveLength(500);
      expect(warnings(runState)).toEqual([['fact_not_written', 'loaded.skills', 'code']]);
    });
  });
});
