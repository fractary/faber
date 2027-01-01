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

/** Every file under a folder, relative to it, with forward slashes */
function filesUnder(dir: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesUnder(dir, name) : [name];
  });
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
    const events = fs.readFileSync(file, 'utf-8').trimEnd().split('\n').map((line) => JSON.parse(line));
    const invalid = events.flatMap((event, i) => (errorsOf(entry.schema ?? '', event) ? [i + 1] : []));
    expect(invalid).toEqual(entry.invalid_lines);
    expect(entry.valid).toBe(invalid.length === 0);

    // It holds the event files beside it, in the order of their names
    const folder = path.join(path.dirname(file), 'events');
    const files = fs.readdirSync(folder).filter((name) => name.endsWith('.json')).sort();
    expect(events).toEqual(files.map((name) => readJson(path.join(folder, name))));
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
