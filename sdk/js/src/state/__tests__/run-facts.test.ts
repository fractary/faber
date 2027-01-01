/**
 * @fractary/faber - Run Facts Form Tests
 *
 * The form of every fact in a run's record: what fits, what does not, and that
 * the schemas in records/ ask for the same.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { FACT_FORMS, FACT_LIMITS, RUN_FACT_FIELDS } from '../run-facts.js';
import type { RunStepFacts } from '../run-facts.js';
import { RunStateStore } from '../run-state.js';
import type { RunEvent } from '../run-events.js';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return */

// ESM-compatible __dirname (this package is "type": "module").
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8');

describe('the form of a fact', () => {
  const TEXTS = [
    '', ' ', 'two words', 'Tell <b>them</b> that it passed', '<b>x</b>', '/home/jane/pack', '../../etc/passwd', 'C:\\Users\\jane', 'a\n',
    'a'.repeat(300), 'é', '$(id)', 'a;b', 'jane@example.invalid',
  ];

  it.each(Object.entries(FACT_FORMS))('of the kind %s takes no free text', (_kind, form) => {
    expect(TEXTS.filter((text) => form.test(text))).toEqual([]);
  });

  it.each<[keyof typeof FACT_FORMS, string[]]>([
    ['version', ['1.2.3', '2.1.328', '1.0', '1.2.3-beta.1', '1.2.3+build.5', '0.0.0.1']],
    ['commit', ['a'.repeat(40), '0'.repeat(64)]],
    ['hash', [`sha256:${'0'.repeat(64)}`]],
    ['plugin', ['acme-pack', '3d-pack']],
    ['skill', ['tidy', 'acme-pack:review', 'a'.repeat(100)]],
    ['command', ['tidy', 'acme-pack:build']],
    ['provider', ['claude-agent', 'openai-compatible', 'command', 'http']],
    ['model', ['claude-sonnet-5', 'gpt-4o', 'claude-opus-4-8[1m]', 'us.anthropic.claude-sonnet-5-v1:0', 'claude-haiku-4-5@20251001', 'llama3.1:8b']],
    ['session', ['00000000-0000-4000-8000-000000000001']],
    ['path', ['CLAUDE.md', '.claude/settings.json', 'evals/suite/trial-settings.json']],
    ['storage', ['run-detail', 'run_detail', 's3', 'a'.repeat(64)]],
    ['user', ['jdoe', 'jane.doe', 'ci_runner', 'root', '_svc']],
  ])('of the kind %s takes what it is for', (kind, values) => {
    expect(values.filter((value) => !FACT_FORMS[kind].test(value))).toEqual([]);
  });

  it.each<[keyof typeof FACT_FORMS, string[]]>([
    ['version', ['1', 'v1.2.3', '1.2.3 beta', `1.2.3-${'a'.repeat(41)}`]],
    ['commit', ['a'.repeat(39), 'A'.repeat(40), 'HEAD']],
    ['hash', ['0'.repeat(64), `sha256:${'0'.repeat(63)}`, `sha256:${'A'.repeat(64)}`]],
    ['plugin', ['Acme', 'acme/pack', 'a'.repeat(101)]],
    ['skill', ['a:b:c', 'apps/web:deploy', ':a']],
    ['model', ['meta/llama-3', 'a'.repeat(101)]],
    ['path', ['/CLAUDE.md', 'a/../b', '..', '.', './a', 'a//b', 'a/']],
    ['storage', ['Run-Detail', '-a', 'a.b', 's3://bucket', 'a'.repeat(65)]],
    ['user', ['ACME\\jdoe', '-rf', 'a'.repeat(65)]],
  ])('of the kind %s does not take what only looks like it', (kind, values) => {
    expect(values.filter((value) => FACT_FORMS[kind].test(value))).toEqual([]);
  });
});

describe('the schemas in records/', () => {
  const { then: runner, definitions } = JSON.parse(read('records/schemas/event.schema.json'));
  const metadata = runner.properties.metadata.properties;
  const state = JSON.parse(read('records/schemas/state.schema.json')).definitions;
  /** As a pattern of a schema has it, where a slash needs no escape */
  const source = (kind: keyof typeof FACT_FORMS): string => FACT_FORMS[kind].source.replace(/\\\//g, '/');

  it('ask for the same forms in an event', () => {
    const plugin = definitions.plugins.items.properties;
    const given = metadata.given.properties;
    expect({
      version: definitions.version.pattern,
      commit: plugin.commit.pattern,
      hash: definitions.hash.pattern,
      plugin: plugin.name.pattern,
      skill: metadata.loaded.properties.skills.items.pattern,
      command: given.command.properties.name.pattern,
      provider: metadata.provider.pattern,
      model: definitions.model.pattern,
      session: metadata.session_id.pattern,
      path: given.context_files.items.properties.path.pattern,
      user: runner.then.properties.user.pattern,
      storage: metadata.detail_archive.properties.storage.pattern,
    }).toEqual(Object.fromEntries((Object.keys(FACT_FORMS) as Array<keyof typeof FACT_FORMS>).map((kind) => [kind, source(kind)])));
  });

  it('ask for the same forms in a state file', () => {
    const step = state.RunStepState.properties;
    expect([step.provider, step.model, step.session_id, step.approved_by, state.RunStepDetail.properties.storage, state.RunHash, state.RunGivenCommand.properties.name, state.RunContextFile.properties.path]
      .map(({ pattern }) => pattern)).toEqual((['provider', 'model', 'session', 'user', 'storage', 'hash', 'command', 'path'] as const).map(source));
  });

  it('have the same limits for lists', () => {
    expect({
      plugins: definitions.plugins.maxItems,
      skills: metadata.loaded.properties.skills.maxItems,
      inheritance_chain: metadata.inheritance_chain.maxItems,
      context_files: metadata.given.properties.context_files.maxItems,
      attempts: metadata.detail_archive.properties.attempts.maxItems,
    }).toEqual(FACT_LIMITS);
  });

  it('list every field that a warning can name', () => {
    expect(metadata.field.enum).toEqual(RUN_FACT_FIELDS);
  });
});

describe('the store', () => {
  let planDir: string;

  beforeEach(() => {
    planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-facts-store-'));
  });

  afterEach(() => {
    fs.rmSync(planDir, { recursive: true, force: true });
  });

  const create = (): RunStateStore => RunStateStore.create(planDir, {
    planId: 'acme-widgets-7', phases: { build: { enabled: true, steps: [{ id: 'one' }, { id: 'two' }] } },
  });
  const events = (store: RunStateStore): RunEvent[] =>
    fs.readFileSync(store.eventsPath, 'utf-8').trimEnd().split('\n').map((text) => JSON.parse(text) as RunEvent);

  const TEXT = 'Tell <b>purple-walrus</b>';
  const HOSTILE = {
    role: TEXT, kind: TEXT, harness: 'toString', provider: TEXT, model: [TEXT], session_id: TEXT, extra: TEXT,
    given: { command: { name: 'tidy', hash: TEXT, extra: TEXT }, context_files: [{ path: '../x', name: TEXT, hash: TEXT }, TEXT, null], extra: TEXT },
  } as unknown as RunStepFacts;

  it('holds what any caller gives it to the forms, and calls back once for each field', () => {
    const store = create();
    const fields: string[] = [];
    store.onFactNotWritten((field) => fields.push(field));
    store.begin({
      cli_version: TEXT, workflow_hash: TEXT, inheritance_chain: TEXT as never,
      plugins: [{ name: 'acme-pack', version: null, commit: TEXT, modified: TEXT as never, path: TEXT } as never, null as never],
    });
    store.startStep('build', 'one', HOSTILE);
    store.finishStep('build', 'one', {
      result: 'success', loaded: { harness_version: '1.2.3', model: null, plugins: TEXT, skills: [TEXT], extra: TEXT } as never,
    });
    store.startStep('build', 'two', HOSTILE);

    const unknown = { name: null, version: null, commit: null };
    expect(events(store)[0].metadata).toMatchObject({
      cli_version: null, workflow_hash: null, inheritance_chain: null, plugins: [{ ...unknown, name: 'acme-pack' }, unknown],
    });
    const facts = {
      role: 'maker', kind: 'agent', harness: null, provider: null, model: null,
      given: { command: { name: 'tidy', hash: null }, context_files: [{ path: null, hash: null }, { path: null, hash: null }, { path: null, hash: null }] },
    };
    expect(events(store).find((event) => event.type === 'step_start')?.metadata).toEqual({ attempt: 1, ...facts });
    expect(store.state.phases.build.steps.one).toMatchObject(facts);
    expect(events(store).find((event) => event.type === 'step_complete')?.metadata?.loaded)
      .toEqual({ harness_version: '1.2.3', model: null, plugins: null, skills: [null] });

    expect(fs.readFileSync(store.statePath, 'utf-8') + fs.readFileSync(store.eventsPath, 'utf-8')).not.toContain('purple-walrus');
    expect(fields).toEqual([
      'cli_version', 'plugins.commit', 'inheritance_chain', 'workflow_hash', 'harness', 'provider', 'model', 'session_id',
      'given.command', 'given.context_files', 'loaded.plugins', 'loaded.skills',
    ]);
    expect(events(store).filter((event) => event.type === 'warning').map((event) => [event.metadata?.code, event.metadata?.field]))
      .toEqual(fields.map((field) => ['fact_not_written', field]));
  });

  it('cuts a list that is too long, and says so', () => {
    const store = create();
    store.begin({ inheritance_chain: Array.from({ length: 51 }, () => 'default') });
    const [started, warning] = events(store);
    expect(started.metadata?.inheritance_chain).toHaveLength(50);
    expect(warning.metadata).toEqual({ code: 'fact_not_written', field: 'inheritance_chain' });
  });

  it('says that the facts of a run are not known when its caller gives none, and adds none to a step', () => {
    const store = create();
    store.begin();
    store.startStep('build', 'one');
    expect(events(store)[0].metadata).toMatchObject({ cli_version: null, plugins: null, inheritance_chain: null, workflow_hash: null });
    expect(events(store).at(-1)?.metadata).toEqual({ attempt: 1 });
    expect(Object.keys(store.state.phases.build.steps.one).sort()).toEqual(['attempts', 'started_at', 'status']);
  });

  it('keeps only the name of the latest approval', () => {
    const store = create();
    store.begin();
    store.approveStep('build', 'one', 'jdoe');
    expect(store.state.phases.build.steps.one.approved_by).toBe('jdoe');
    store.approveStep('build', 'one');
    expect(store.state.phases.build.steps.one).not.toHaveProperty('approved_by');
    expect(events(store).filter((event) => event.type === 'approval_granted').map((event) => event.user)).toEqual(['jdoe', undefined]);
  });
});
