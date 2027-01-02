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

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/explicit-function-return-type */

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
      write(path.join(root, 'trial', 'settings.json'), '{"a":1}\n');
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
            { path: 'trial/settings.json', hash: sha256('{"a":1}\n') },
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

    it.each(['opencode', 'codex'])('name the harness that really ran a step that asks for %s', async (harness) => {
      workflow.phases.build.steps[0].harness = harness;
      const runState = newRun();
      await run(runState);
      expect(sessions).toHaveLength(1);
      expect(ofType(runState, 'step_start')[0].metadata).toMatchObject({ harness: 'claude-code', provider: 'claude-agent' });
      expect(savedStep(runState).harness).toBe('claude-code');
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

    it('name the commit of each plugin as it is when the session starts, and say that it has changes', async () => {
      init = { claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: [], plugins: [{ name: 'acme-pack', path: pack }] };
      const agent = { name: 'Agent', prompt: 'Go on' };
      const shell = (id: string, command: string): any => ({ id, name: id, prompt: `!cd '${pack}' && ${command}` });
      workflow.phases.build.steps = [
        { ...agent, id: 'one' },
        shell('commit', "echo 1 > new.md && git add -A && git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q -m 'A change'"),
        { ...agent, id: 'two' },
        shell('change', 'echo 2 > new.md'),
        { ...agent, id: 'three' },
      ];
      const runState = newRun();
      await run(runState);
      const commit = git(pack, 'rev-parse', 'HEAD');
      expect(commit).not.toBe(packCommit);
      const plugin = { name: 'acme-pack', version: null };
      expect(ofType(runState, 'step_complete').flatMap(({ metadata }) => metadata?.loaded?.plugins ?? [])).toEqual([
        { ...plugin, commit: packCommit }, { ...plugin, commit }, { ...plugin, commit, modified: true },
      ]);
    });

    it('keep what is known when one plugin of the report is not one', async () => {
      const unknown = { name: null, version: null, commit: null };
      init = {
        claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: ['tidy'],
        plugins: [null, { name: 'nul', path: 'a\0b' }, { name: 'relative', path: '.' }, 5, { name: 'acme-pack', path: pack }],
      };
      const runState = newRun();
      expect((await run(runState)).status).toBe('completed');
      expect(ofType(runState, 'step_complete').at(-1).metadata.loaded).toEqual({
        harness_version: '2.1.328', model: 'claude-sonnet-5', skills: ['tidy'],
        plugins: [unknown, { ...unknown, name: 'nul' }, { ...unknown, name: 'relative' }, unknown, { name: 'acme-pack', version: null, commit: packCommit }],
      });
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
        role: 'maker', harness: 'claude-code', model: null, given: { command: null, context_files: expect.arrayContaining([{ path: null, name: 'run_settings', hash: null }]) },
      });
      expect(committed(runState)).not.toContain(MARKER);
      // Once for each field, on the first step it was left out of
      expect(warnings(runState)).toEqual([
        ['fact_not_written', 'plugins.name', undefined],
        ['fact_not_written', 'plugins.version', undefined],
        ['fact_not_written', 'inheritance_chain', undefined],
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

  describe('that cannot be looked up', () => {
    /** An executor of agent steps that answers as it is told */
    const registryOf = (executor: Record<string, unknown>, result: Record<string, unknown> = {}): ExecutorRegistry => {
      const registry = new ExecutorRegistry();
      registry.register('claude-agent', () => ({
        provider: 'claude-agent',
        execute: () => Promise.resolve({ output: '{"status":"success","message":"m"}', status: 'success', metadata: { provider: 'x', duration_ms: 1 }, ...result }),
        validate: () => Promise.resolve({ valid: true }),
        ...executor,
      }) as any);
      return registry;
    };
    const runWith = (registry: ExecutorRegistry, runState: RunStateStore, options: Partial<WorkflowExecuteOptions> = {}): Promise<WorkflowExecuteResult> =>
      new WorkflowExecutor(registry).execute(workflow, { workId: '7', workingDirectory: root, runState, ...options });
    const statusOf = (runState: RunStateStore): string => JSON.parse(fs.readFileSync(runState.statePath, 'utf-8')).status;

    it.each<[string, unknown, string[]]>([
      ['text that is no field', [FREE_TEXT, 'model', 7, null], ['model']],
      ['no list', 5, []],
      ['a text', 'model', []],
    ])('count as left out only when an executor names a field, and not for %s', async (_what, facts_not_written, fields) => {
      const runState = newRun();
      const told: string[] = [];
      await runWith(registryOf({}, { facts_not_written }), runState, { onWarning: (message) => told.push(message) });
      expect(statusOf(runState)).toBe('completed');
      expect(warnings(runState).map(([, field]) => field)).toEqual(fields);
      expect(committed(runState) + JSON.stringify(told)).not.toContain(MARKER);
    });

    it.each<[string, () => Partial<WorkflowExecuteOptions>]>([
      ['a version of the CLI', () => ({ cliVersion: FREE_TEXT })],
      ['a model', () => { workflow.phases.build.steps[0].model = FREE_TEXT; return {}; }],
      ['what a session loaded', () => { init = { claude_code_version: FREE_TEXT }; return {}; }],
    ])('do not end a run when its caller throws at the warning about %s', async (_what, prepare) => {
      const options = prepare();
      const runState = newRun();
      const result = await run(runState, { ...options, onWarning: () => { throw new Error('The caller fails'); } });
      expect(result.status).toBe('completed');
      expect(statusOf(runState)).toBe('completed');
      expect(savedStep(runState).status).toBe('completed');
      expect(warnings(runState)).toHaveLength(1);
    });

    it.each<[string, () => unknown, unknown]>([
      ['throws', () => { throw new Error(FREE_TEXT); }, null],
      ['says nothing', () => null, null],
      ['lists its files as text', () => ({ model: 'm', files: 'x' }), null],
      ['lists files that are none', () => ({ model: 'm', files: [{}, null, { file: 'a\0b' }] }), Array(3).fill({ path: null, hash: null })],
    ])('are not known when an executor that is asked about its session %s', async (_what, describeSession, files) => {
      const runState = newRun();
      const result = await runWith(registryOf({ describeSession }), runState, { plugins: [pack] });
      expect(result.status).toBe('completed');
      // What does not come from the executor is still known
      expect(savedStep(runState).given).toEqual({ command: { name: 'acme-pack:build', hash: sha256('Build it.\n') }, context_files: files });
      expect(committed(runState)).not.toContain(MARKER);
    });

    it('are not known of a plugin whose folder is no path, and still are of the next', async () => {
      const runState = newRun();
      const result = await run(runState, { plugins: ['a\0b', 5 as unknown as string, pack] });
      expect(result.status).toBe('completed');
      const unknown = { name: null, version: null, commit: null };
      expect(events(runState)[0].metadata.plugins).toEqual([unknown, unknown, { name: 'acme-pack', version: '1.2.3', commit: packCommit }]);
      expect(savedStep(runState).given.command.hash).toBe(sha256('Build it.\n'));
    });
  });

  describe('that come from files', () => {
    const contextFile = async (): Promise<unknown> => {
      const runState = newRun();
      expect((await run(runState)).status).toBe('completed');
      return savedStep(runState).given.context_files[0];
    };
    const claudeMd = (): string => path.join(root, 'CLAUDE.md');

    it('have no hash for a pipe, a device or a folder', async () => {
      const notHashed = { path: 'CLAUDE.md', hash: null };
      fs.rmSync(claudeMd());
      execFileSync('mkfifo', [claudeMd()]);
      expect(await contextFile()).toEqual(notHashed);
      fs.rmSync(claudeMd());
      fs.symlinkSync('/dev/zero', claudeMd());
      expect(await contextFile()).toEqual(notHashed);
      fs.rmSync(claudeMd());
      fs.mkdirSync(claudeMd());
      expect(await contextFile()).toEqual(notHashed);
    });

    it('have a hash up to 10 MiB', async () => {
      const limit = 10 * 1024 * 1024;
      fs.truncateSync(claudeMd(), 0);
      fs.truncateSync(claudeMd(), limit);
      expect(await contextFile()).toEqual({ path: 'CLAUDE.md', hash: sha256('\0'.repeat(limit)) });
      fs.truncateSync(claudeMd(), limit + 1);
      expect(await contextFile()).toEqual({ path: 'CLAUDE.md', hash: null });
    });

    it('do not confirm what a file outside the run\'s root or the plugin holds', async () => {
      const secret = path.join(dir, 'secret.md');
      write(secret, 'A secret.\n');
      const link = (file: string, target: string): void => {
        fs.rmSync(file);
        fs.symlinkSync(target, file);
      };
      link(claudeMd(), secret);
      link(path.join(pack, 'commands', 'build.md'), secret);
      link(path.join(root, '.claude', 'commands', 'tidy.md'), secret);
      workflow.phases.build.steps.push({ id: 'tidy', name: 'Tidy', prompt: '/tidy' });
      const runState = newRun();
      await run(runState, { plugins: [pack] });
      expect(savedStep(runState).given.command).toEqual({ name: 'acme-pack:build', hash: null });
      expect(savedStep(runState).given.context_files[0]).toEqual({ path: 'CLAUDE.md', hash: null });
      expect(savedStep(runState, 'build', 'tidy').given.command).toEqual({ name: 'tidy', hash: null });
      expect(committed(runState)).not.toContain(sha256('A secret.\n'));

      // A link that stays inside has the hash of the file it leads to
      write(path.join(root, 'docs', 'rules.md'), 'Rules.\n');
      link(claudeMd(), path.join(root, 'docs', 'rules.md'));
      expect(await contextFile()).toEqual({ path: 'CLAUDE.md', hash: sha256('Rules.\n') });
    });

    it('name nothing of a plugin whose manifest is a pipe or too large', async () => {
      const manifest = path.join(pack, '.claude-plugin', 'plugin.json');
      const nameOf = async (): Promise<unknown> => {
        const runState = newRun();
        await run(runState, { plugins: [pack] });
        return events(runState)[0].metadata.plugins[0].name;
      };
      const json = JSON.stringify({ name: 'acme-pack' });
      write(manifest, json.padEnd(256 * 1024));
      expect(await nameOf()).toBe('acme-pack');
      write(manifest, json.padEnd(256 * 1024 + 1));
      expect(await nameOf()).toBeNull();
      fs.rmSync(manifest);
      execFileSync('mkfifo', [manifest]);
      expect(await nameOf()).toBeNull();
    });
  });

  describe('that come from git', () => {
    it('start no file system monitor that a plugin\'s repository names', async () => {
      const ran = path.join(dir, 'ran');
      const monitor = path.join(dir, 'monitor.sh');
      write(monitor, `#!/bin/sh\necho ran > '${ran}'\n`);
      fs.chmodSync(monitor, 0o755);
      git(pack, 'config', 'core.fsmonitor', monitor);
      init = { claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: [], plugins: [{ name: 'acme-pack', path: pack }] };
      const runState = newRun();
      await run(runState, { plugins: [pack] });
      expect(events(runState)[0].metadata.plugins[0].commit).toBe(packCommit);
      expect(fs.existsSync(ran)).toBe(false);
    });

    it.each(['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_DIR'])('do not depend on %s', async (variable) => {
      const before = process.env[variable];
      process.env[variable] = path.join(dir, 'missing');
      try {
        const runState = newRun();
        await run(runState, { plugins: [pack] });
        expect(events(runState)[0].metadata.plugins).toEqual([{ name: 'acme-pack', version: '1.2.3', commit: packCommit }]);
      } finally {
        if (before === undefined) delete process.env[variable];
        else process.env[variable] = before;
      }
    });

    it('have no commit when git does not say whether the folder has changes', async () => {
      // git reads the commit without the index, and looks for changes with it
      write(path.join(pack, '.git', 'index'), 'not an index');
      const runState = newRun();
      await run(runState, { plugins: [pack] });
      expect(events(runState)[0].metadata.plugins).toEqual([{ name: 'acme-pack', version: '1.2.3', commit: null }]);
    });

    it('are looked up for no more plugins than the record takes', async () => {
      const log = path.join(dir, 'git.log');
      const bin = path.join(dir, 'bin');
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
      write(path.join(bin, 'git'), `#!/bin/sh\npwd >> '${log}'\nexec '${real}' "$@"\n`);
      fs.chmodSync(path.join(bin, 'git'), 0o755);
      const folders = Array.from({ length: 130 }, (_each, i) => path.join(dir, 'many', `p${i}`));
      for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
      const lookups = (): number => {
        const seen = fs.readFileSync(log, 'utf-8').split('\n').filter((line) => line.includes('/many/')).length;
        fs.rmSync(log);
        return seen;
      };
      const PATH = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${PATH}`;
      try {
        const passed = newRun();
        await run(passed, { plugins: folders });
        expect(lookups()).toBe(100);
        expect(events(passed)[0].metadata.plugins).toHaveLength(100);
        expect(warnings(passed)).toEqual([['fact_not_written', 'plugins', undefined]]);

        init = { claude_code_version: '2.1.328', model: 'claude-sonnet-5', skills: [], plugins: folders.map((folder, i) => ({ name: `p${i}`, path: folder })) };
        const reported = newRun();
        await run(reported);
        expect(lookups()).toBe(100);
        expect(ofType(reported, 'step_complete').at(-1).metadata.loaded.plugins).toHaveLength(100);
        expect(warnings(reported)).toEqual([['fact_not_written', 'loaded.plugins', 'code']]);
      } finally {
        process.env.PATH = PATH;
      }
    });
  });
});
