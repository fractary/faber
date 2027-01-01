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

  it.each(index.filter((entry) => entry.shape !== 'unreadable'))('$path is valid: $valid', (entry) => {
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

  it.each(index.filter((entry) => entry.shape === 'unreadable'))('$path cannot be read', (entry) => {
    expect(entry).toMatchObject({ record_version: null, valid: false });
    expect(() => readJson(path.join(FIXTURES, entry.path))).toThrow(SyntaxError);
  });

  it('name version 1 and a writer in their state files, or are not valid', () => {
    const states = index.filter((entry) => entry.schema === 'state.schema.json' && entry.record_version !== null);
    for (const entry of states) {
      const state = readJson(path.join(FIXTURES, entry.path));
      expect({ path: entry.path, version: state.record_version ?? 0, named: state.writer !== undefined, valid: entry.valid })
        .toEqual({ path: entry.path, version: entry.record_version, named: entry.record_version === 1, valid: entry.record_version === 1 });
    }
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
