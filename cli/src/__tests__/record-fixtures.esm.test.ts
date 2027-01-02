/**
 * The run record's contract: the schemas and sample records in records/, and
 * the copies of them elsewhere in this repository
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Ajv from 'ajv';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCHEMAS = path.join(REPO_ROOT, 'records', 'schemas');
const FIXTURES = path.join(REPO_ROOT, 'records', 'fixtures');

interface FixtureEntry {
  path: string;
  shape: string;
  record_version: 0 | 1 | null;
  schema: string | null;
  valid: boolean | null;
  /** Of an events.jsonl: the lines that do not match the schema, from 1 */
  invalid_lines?: number[];
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const index: FixtureEntry[] = readJson(path.join(FIXTURES, 'index.json')).files;

const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validators = new Map(
  ['plan.schema.json', 'state.schema.json', 'event.schema.json'].map((name) => [name, ajv.compile(readJson(path.join(SCHEMAS, name)))]),
);

/** The errors a schema finds in a value, or null when it is valid */
function errorsOf(schema: string, value: unknown) {
  const validate = validators.get(schema);
  if (!validate) throw new Error(`There is no schema ${schema}`);
  validate(value);
  return validate.errors ?? null;
}

/** The lines of an event log: the event of each, or undefined where the line is not JSON */
function readLog(file: string) {
  return fs.readFileSync(file, 'utf-8').trimEnd().split('\n').map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  });
}

/** Every file under a folder, relative to it, with forward slashes */
function filesUnder(dir: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesUnder(dir, name) : [name];
  });
}

/** Where a schema refuses a value, each place once */
function refused(schema: string, value: unknown) {
  const all = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false, allErrors: true });
  const validate = all.compile({ ...readJson(path.join(SCHEMAS, schema)), $id: undefined });
  validate(value);
  return [...new Set((validate.errors ?? [])
    // A nullable object is an anyOf, whose other branch asks for null
    .filter((error) => !['if', 'anyOf'].includes(error.keyword) && error.params.type !== 'null')
    .map((error) => error.instancePath))];
}

describe('the plan schema', () => {
  it('has an equal copy in the CLI, which ships it', () => {
    expect(readJson(path.join(REPO_ROOT, 'cli', 'schemas', 'plan.schema.json'))).toEqual(readJson(path.join(SCHEMAS, 'plan.schema.json')));
  });
});

describe('the plugin\'s example state', () => {
  it('matches the state schema', () => {
    const example = readJson(path.join(REPO_ROOT, 'plugins', 'faber', 'config', 'state.example.json'));
    expect(errorsOf('state.schema.json', example)).toBeNull();
  });
});

describe('the sample records', () => {
  it('are all in the index, once', () => {
    const files = filesUnder(FIXTURES).filter((file) => file !== 'index.json');
    expect(index.map((entry) => entry.path).sort()).toEqual(files.sort());
  });

  it.each(index.filter((entry) => entry.shape !== 'unreadable' && !entry.path.endsWith('.jsonl')))('$path is valid: $valid', (entry) => {
    const text = fs.readFileSync(path.join(FIXTURES, entry.path), 'utf-8');
    const value = JSON.parse(text);
    if (entry.schema === null) {
      expect(entry.valid).toBeNull();
    } else if (entry.valid) {
      expect(errorsOf(entry.schema, value)).toBeNull();
    } else {
      expect(errorsOf(entry.schema, value)).not.toBeNull();
    }
  });

  it.each(index.filter((entry) => entry.path.endsWith('.jsonl')))('$path is valid but for the lines $invalid_lines', (entry) => {
    const file = path.join(FIXTURES, entry.path);
    const events = readLog(file);
    // A line that is not JSON matches no schema either
    const invalid = events.flatMap((event, i) => (event === undefined || errorsOf(entry.schema ?? '', event) ? [i + 1] : []));
    expect(invalid).toEqual(entry.invalid_lines);
    expect(entry.valid).toBe(invalid.length === 0);

    // A log that the gateway consolidated holds the event files beside it, in the order of their names
    const folder = path.join(path.dirname(file), 'events');
    if (!fs.existsSync(folder)) return;
    const files = fs.readdirSync(folder).filter((name) => name.endsWith('.json')).sort();
    expect(events).toEqual(files.map((name) => readJson(path.join(folder, name))));
  });

  it.each(index.filter((entry) => entry.path.startsWith('version-1/') && entry.path.endsWith('.jsonl')))('$path says what its state says', (entry) => {
    const file = path.join(FIXTURES, entry.path);
    const events = readLog(file);
    const state = readJson(path.join(path.dirname(path.dirname(file)), `state-${path.basename(path.dirname(file))}.json`));
    expect(events.map((event) => [event.event_id, event.run_id, event.source]))
      .toEqual(events.map((_event, i) => [i + 1, state.run_id, 'runner']));
    const times = events.map((event) => event.timestamp);
    expect(times).toEqual([...times].sort());
    expect(times[0]).toBe(state.started_at);

    // The state of each step that the runner ran is that of the step's last attempt
    const last = new Map(events.filter((event) => /^step_(start|complete|error)$/.test(event.type)).map((event) => [`${event.phase}:${event.step}`, event]));
    for (const [id, event] of last) {
      const [phase, step] = id.split(':');
      const { attempts, result, duration_ms, started_at, completed_at, cost_usd, tokens_used } = state.phases[phase].steps[step];
      const { metadata } = event;
      // Cost and tokens in the state are those of all the step's attempts
      const spent = events.filter((other) => `${other.phase}:${other.step}` === id && /^step_(complete|error)$/.test(other.type)).map((other) => other.metadata);
      const sum = (key: 'cost_usd' | 'tokens_used', side?: string) => {
        const reported = spent.filter((each) => each[key] !== undefined).map((each) => side ? each[key][side] : each[key]);
        return reported.length > 0 ? reported.reduce((total, each) => total + each, 0) : undefined;
      };
      const cost = sum('cost_usd');
      const tokens = sum('tokens_used', 'input') === undefined ? undefined : { input: sum('tokens_used', 'input'), output: sum('tokens_used', 'output') };
      expect({ id, attempt: metadata.attempt, result: metadata.result, cost, tokens, duration: event.duration_ms, at: event.timestamp })
        .toEqual({ id, attempt: attempts, result, cost: cost_usd, tokens: tokens_used, duration: duration_ms, at: completed_at ?? started_at });
    }

    // So are the facts of each step, and who approved it
    const factsOf = ({ role, kind, harness, provider, model, session_id, given }: Record<string, unknown>) =>
      ({ role, kind, harness, provider, model, session_id, given });
    const started = new Map(events.filter((event) => event.type === 'step_start').map((event) => [`${event.phase}:${event.step}`, event]));
    const approved = new Map(events.filter((event) => event.type === 'approval_granted').map((event) => [`${event.phase}:${event.step}`, event]));
    for (const [id, event] of started) {
      const [phase, step] = id.split(':');
      const saved = state.phases[phase].steps[step];
      expect({ id, ...factsOf(saved), user: saved.approved_by }).toEqual({ id, ...factsOf(event.metadata), user: approved.get(id)?.user });
    }

    // So is where the detail of each step's latest attempt is, by the last stop that handled it
    const stops = events.flatMap((event) => event.metadata?.detail_archive ?? []);
    const handled = new Map(stops.flatMap((stop) => (stop.attempts ?? []).map((each: { phase: string; step: string; attempt: number; archived: boolean }) =>
      [`${each.phase}:${each.step}:${each.attempt}`, { archived: each.archived, storage: stop.storage }] as const)));
    for (const [id] of started) {
      const [phase, step] = id.split(':');
      const { attempts, detail } = state.phases[phase].steps[step];
      expect({ id, detail }).toEqual({ id, detail: handled.get(`${id}:${attempts}`) });
    }

    // A stop that archived has that on its last line, after the line that says how it stopped and a warning
    if (stops.length > 0) expect(events.at(-1).metadata.detail_archive).toEqual(stops.at(-1));
    const ending = events.filter((event) => !event.metadata?.detail_archive && event.metadata?.code !== 'detail_not_archived').at(-1);
    if (['completed', 'failed'].includes(state.status) && state.writer.name === 'runner') {
      const { status: run_status, steps_completed: done, cost_usd, tokens_used, failure_recoveries = [] } = state;
      expect(ending.metadata).toEqual({ run_status, steps_completed: done.length, cost_usd, tokens_used, failure_recoveries: failure_recoveries.length });
    } else {
      // The runner never saw these runs end
      expect(ending.type).toBe({ awaiting_approval: 'approval_request', in_progress: 'step_start', completed: 'step_error' }[state.status as string]);
    }
  });

  it('hold an event log that a careless reader gets wrong', () => {
    const entry = index.find((e) => e.path.startsWith('hostile/') && e.path.endsWith('.jsonl'));
    const file = path.join(FIXTURES, entry?.path ?? '');
    const events = readLog(file);
    expect(fs.readFileSync(file, 'utf-8').endsWith('\n')).toBe(false);
    expect(events.at(-1)).toBeUndefined();
    expect(events.some((event) => Array.isArray(event))).toBe(true);

    const ids = events.flatMap((event) => event?.event_id ?? []);
    expect(ids).not.toEqual([...ids].sort());
    expect(new Set(ids).size).toBeLessThan(ids.length);

    // Only the lines that the runner wrote, and that match the schema, say how the step ended
    const ended = events.filter((event) => /^step_(complete|error)$/.test(event?.type));
    expect(ended.map((event) => [event.source, event.status, errorsOf('event.schema.json', event) === null]))
      .toEqual([['runner', 'failed', true], ['workflow-run', 'completed', true], ['runner', 'completed', false], ['runner', 'completed', false]]);
    expect(ended[2].metadata.tokens_used.input).toEqual(expect.any(String));
    // The last one is refused for its step's ID alone
    expect(errorsOf('event.schema.json', ended[3])?.[0]).toMatchObject({ instancePath: '/step', keyword: 'pattern' });
    expect(errorsOf('event.schema.json', { ...ended[3], step: 'test' })).toBeNull();
    const claim = events.find((event) => event?.type === 'workflow_complete');
    expect(claim).toMatchObject({ source: 'runner', user: expect.any(String), message: expect.any(String), artifacts: expect.any(Array) });
  });

  it.each<[string, Record<string, unknown>]>([
    ['cost_usd', { cost_usd: '0.10' }],
    ['cost_usd', { cost_usd: null }],
    ['exit_code', { exit_code: 1.5 }],
    ['attempt', { attempt: 'first' }],
    ['tokens_used', { tokens_used: { input: 1 } }],
    ['tokens_used', { tokens_used: { input: 1, output: 'text' } }],
    ['handler_cost_usd', { handler_cost_usd: -1 }],
    ['steps_completed', { steps_completed: [] }],
    ['workflow_id', { workflow_id: 7 }],
    ['reasons', { reasons: 'text' }],
  ])('have a schema that holds a runner line to the type of %s', (field, metadata) => {
    const event = { event_id: 1, type: 'checkpoint', timestamp: '2030-05-07T03:00:00.000Z', run_id: 'acme-widgets-16-run-2030-05-07T03-00-00Z', metadata };
    expect(errorsOf('event.schema.json', { ...event, source: 'runner' })?.[0].instancePath).toContain(`/metadata/${field}`);
    // What a session puts there is its own
    expect(errorsOf('event.schema.json', { ...event, source: 'workflow-run' })).toBeNull();
  });

  it.each(['Run tests', 'run_tests', '1-test', ''])('have a schema that holds a runner line to the form of a step ID: %j', (step) => {
    const event = { event_id: 1, type: 'step_start', timestamp: '2030-05-07T03:00:00.000Z', run_id: 'acme-widgets-16-run-2030-05-07T03-00-00Z', step };
    expect(errorsOf('event.schema.json', { ...event, source: 'runner' })?.[0].instancePath).toBe('/step');
    expect(errorsOf('event.schema.json', { ...event, source: 'workflow-run' })).toBeNull();
  });

  it.each(index.filter((entry) => entry.shape === 'unreadable'))('$path cannot be read', (entry) => {
    expect(entry).toMatchObject({ record_version: null, valid: false });
    expect(() => readJson(path.join(FIXTURES, entry.path))).toThrow(SyntaxError);
  });

  it('have the version the index says, and are not valid without one', () => {
    const states = index.filter((entry) => entry.schema === 'state.schema.json' && entry.record_version !== null);
    for (const entry of states) {
      const state = readJson(path.join(FIXTURES, entry.path));
      expect({ path: entry.path, version: state.record_version ?? 0 }).toEqual({ path: entry.path, version: entry.record_version });
      if (entry.record_version === 0) expect(entry).toMatchObject({ valid: false });
    }
  });

  it('hold a record of each version that a session wrote to', () => {
    const versions = index
      .filter((entry) => entry.schema === 'state.schema.json' && entry.shape !== 'unreadable')
      .filter((entry) => readJson(path.join(FIXTURES, entry.path)).writer?.name === 'session')
      .map((entry) => entry.record_version);
    expect(versions).toEqual([1, 0]);
  });

  it('hold an ID that is refused for its form, and a valid record under another run\'s name', () => {
    const folder = (name: string) => index.filter((entry) => entry.path.startsWith(`hostile/${name}/`));
    const [badId] = folder('acme-widgets-14');
    const errors = errorsOf('state.schema.json', readJson(path.join(FIXTURES, badId.path)));
    // Each ID fails its pattern. Without allErrors the first one is reported
    expect(errors?.map((error) => [error.instancePath, error.keyword])).toEqual([['/run_id', 'pattern']]);

    const [other] = folder('acme-widgets-15');
    const state = readJson(path.join(FIXTURES, other.path));
    expect(other.valid).toBe(true);
    expect(other.path).not.toContain(state.plan_id);
    expect(path.basename(other.path)).not.toBe(`state-${state.run_id.split('-run-')[1]}.json`);
  });

  it('hold text in the place of each kind of fact, and every one is refused', () => {
    const [stateEntry, logEntry] = index.filter((entry) => entry.path.startsWith('hostile/acme-widgets-17/'));

    const step = '/phases/build/steps/implement';
    expect(refused('state.schema.json', readJson(path.join(FIXTURES, stateEntry.path))).sort()).toEqual([
      'approved_by', 'given/command/hash', 'given/command/name', 'given/context_files/0/path', 'harness', 'model', 'provider', 'session_id',
    ].map((field) => `${step}/${field}`));

    const log = readLog(path.join(FIXTURES, logEntry.path));
    expect((logEntry.invalid_lines ?? []).map((line) => refused('event.schema.json', log[line - 1]))).toEqual([
      ['/metadata/plugins/0/name'],
      ['/metadata/plugins/0/path'],
      ['/metadata/workflow_hash'],
      ['/metadata/model'],
      ['/metadata/session_id'],
      ['/metadata/given/command/name'],
      ['/metadata/given/context_files/0/path'],
      ['/metadata/loaded/skills/1'],
      ['/user'],
      ['/user'],
      ['/metadata/field'],
    ]);
  });

  it('hold text, folders and addresses where the archive of a run\'s detail goes, and every one is refused', () => {
    const [stateEntry, logEntry] = index.filter((entry) => entry.path.startsWith('hostile/acme-widgets-18/'));
    expect(refused('state.schema.json', readJson(path.join(FIXTURES, stateEntry.path)))).toEqual([
      'step-a/detail/storage', 'step-b/detail/storage', 'step-c/detail/storage', 'step-d/detail/storage', 'step-e/detail/archived', 'step-f/detail',
    ].map((field) => `/phases/build/steps/${field}`));

    const log = readLog(path.join(FIXTURES, logEntry.path));
    expect((logEntry.invalid_lines ?? []).map((line) => refused('event.schema.json', log[line - 1]))).toEqual([
      ...Array.from({ length: 4 }, () => ['/metadata/detail_archive/storage']),
      ['/metadata/detail_archive/archived'],
      ['/metadata/detail_archive/files'],
      ['/metadata/detail_archive'],
      ['/metadata/detail_archive/attempts/0/step'],
      ['/metadata/detail_archive/attempts/0'],
      // Only a checkpoint says what was archived
      ['/metadata/detail_archive'],
      ['/metadata/reason'],
      ['/metadata'],
      ['/metadata/code'],
      // A reason of the archive is none for a retry
      ['/metadata/reason'],
    ]);
  });

  it('hold text, folders and addresses where a save of a run is told of, and every one is refused', () => {
    const [stateEntry, logEntry] = index.filter((entry) => entry.path.startsWith('hostile/acme-widgets-19/'));
    expect(refused('state.schema.json', readJson(path.join(FIXTURES, stateEntry.path)))).toEqual(['/error_code', '/work/commit', '/work/unsaved']);

    const log = readLog(path.join(FIXTURES, logEntry.path));
    expect((logEntry.invalid_lines ?? []).map((line) => refused('event.schema.json', log[line - 1]))).toEqual([
      ['/metadata/reason'],
      ['/metadata'],
      // A reason for a save that was not written is none for one that was not pushed, nor the other way round
      ['/metadata/reason'],
      ['/metadata/reason'],
      ['/metadata/reason'],
      ['/metadata/code'],
      ['/metadata/reason'],
    ]);
  });

  it('of version 0 in the current shape lack only the version and the writer', () => {
    const states = index.filter((entry) => entry.shape === 'current' && entry.record_version === 0 && entry.schema === 'state.schema.json');
    expect(states.length).toBeGreaterThan(0);
    for (const entry of states) {
      const state = readJson(path.join(FIXTURES, entry.path));
      const stamped = { ...state, record_version: 1, writer: { name: 'session', version: '0.0.0' } };
      expect({ path: entry.path, errors: errorsOf('state.schema.json', stamped) }).toEqual({ path: entry.path, errors: null });
    }
  });
});
