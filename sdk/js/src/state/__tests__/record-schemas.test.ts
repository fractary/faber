/**
 * @fractary/faber - Record Schema Tests
 *
 * The schemas in records/ say what the code says: the state types of this SDK,
 * and the Event Gateway's event.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { PLAN_ID_PATTERN, STEP_ID_PATTERN, parseRunId } from '../../paths.js';
import { FACT_FORMS, FACT_LIMITS, RUN_FACT_FIELDS } from '../run-facts.js';

// ESM-compatible __dirname (this package is "type": "module").
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const GENERATOR = path.join(REPO_ROOT, 'sdk', 'js', 'scripts', 'generate-state-schema.js');

const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8');
const readJson = (file: string): any => JSON.parse(read(file));
const generate = (...args: string[]): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, [GENERATOR, ...args], { encoding: 'utf-8' });

describe('the state schema', () => {
  it('is what the script generates from the state types now', () => {
    const { status, stderr } = generate('--check');
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
  });

  it('has an equal copy in the plugin', () => {
    expect(readJson('plugins/faber/config/state.schema.json')).toEqual(readJson('records/schemas/state.schema.json'));
  });

  it('requires version 1 and a writer', () => {
    const schema = readJson('records/schemas/state.schema.json');
    expect(schema.required).toEqual(expect.arrayContaining(['record_version', 'writer']));
    expect(schema.properties.record_version.const).toBe(1);
    expect(schema.definitions.RunWriter.required).toEqual(['name', 'version']);
  });
});

describe('the IDs in the state schema', () => {
  const { plan_id: planId, run_id: runId } = readJson('records/schemas/state.schema.json').properties;

  it('have the form of a plan ID that the SDK enforces', () => {
    expect(planId.pattern).toBe(PLAN_ID_PATTERN.source);
    // A run ID starts with its plan's ID
    expect(runId.pattern.startsWith(`${PLAN_ID_PATTERN.source.slice(0, -1)}-run-`)).toBe(true);
  });

  it.each([
    'acme-7-run-2030-03-04T10-00-00Z',
    'acme-7-run-2030-03-04T10-00-00Z-2',
    'acme-7-run-2030-03-04T10-00-00',
    'acme-7-run-2030-03-04T10:00:00Z',
    'acme-7-run-latest',
    'acme-7',
  ])('agree with parseRunId about %s', (id) => {
    expect(new RegExp(runId.pattern).test(id)).toBe(parseRunId(id) !== null);
  });
});

describe('the state schema generator', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-state-schema-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function generateFrom(source: string): ReturnType<typeof generate> {
    const file = path.join(dir, 'types.ts');
    fs.writeFileSync(file, source);
    return generate('--source', file);
  }

  it('maps the constructs it knows', () => {
    const { stdout } = generateFrom(`
      interface Base {
        /**
         * An ID
         * @pattern ^a$
         */
        id?: string;
        n: number;
      }
      type Level = 'low' | 'high';
      export interface RunRecord extends Base {
        id: string; level: Level; code: 1 | 2; flag?: boolean; note: string | null;
        list: Level[]; map: Record<string, unknown>;
        level_or_none: Level | null; list_or_none: string[] | null;
        /** @pattern ^a$ */
        token: string | null;
      }
    `);
    const schema = JSON.parse(stdout);
    expect(schema.required).toEqual(['id', 'n', 'level', 'code', 'note', 'list', 'map', 'level_or_none', 'list_or_none', 'token']);
    expect(schema.properties).toEqual({
      // Narrowed by RunRecord: the description stays, the pattern goes with the type it was on
      id: { description: 'An ID', type: 'string' },
      n: { type: 'number' },
      level: { $ref: '#/definitions/Level' },
      code: { type: 'number', enum: [1, 2] },
      flag: { type: 'boolean' },
      note: { type: ['string', 'null'] },
      list: { type: 'array', items: { $ref: '#/definitions/Level' } },
      map: { type: 'object', additionalProperties: {} },
      level_or_none: { anyOf: [{ $ref: '#/definitions/Level' }, { type: 'null' }] },
      list_or_none: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
      token: { type: ['string', 'null'], pattern: '^a$' },
    });
    expect(schema.definitions).toEqual({ Level: { type: 'string', enum: ['low', 'high'] } });
  });

  it.each([
    ['a mixed union', 'when: string | number'],
    ['a type from elsewhere', 'when: Date'],
    ['an inline object', 'when: { at: string }'],
    ['an intersection', 'when: string & { brand: 1 }'],
    ['a method', 'when(): string'],
    ['an index signature', '[key: string]: string'],
    ['a JSDoc tag it does not know', '/** @minimum 1 */ when: number'],
    ['a pattern on a number', '/** @pattern ^1 */ when: number'],
    ['a pattern on a list or null', '/** @pattern ^1 */ when: string[] | null'],
    ['a mixed union with null', 'when: string | number | null'],
  ])('stops at %s', (_what, member) => {
    const { status, stdout, stderr } = generateFrom(`export interface RunRecord {\n  ${member};\n}`);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('types.ts:2: ');
  });
});

describe('the event schema', () => {
  /** A list of strings that the gateway's types.ts declares as `export const <name> = [...] as const` */
  function gatewayList(name: string): string[] {
    const body = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`).exec(read('mcp/server/src/types.ts'))?.[1];
    if (!body) throw new Error(`mcp/server/src/types.ts has no list ${name}`);
    return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  }

  it.each([
    ['type', 'EventTypes'],
    ['phase', 'Phases'],
    ['status', 'EventStatuses'],
  ])('lists every %s the Event Gateway knows, and no other', (property, list) => {
    const expected = gatewayList(list);
    expect(expected.length).toBeGreaterThan(0);
    expect(readJson('records/schemas/event.schema.json').properties[property].enum).toEqual(expected);
    // The plugin's event schema also lists null as a phase
    const plugin: Array<string | null> = readJson('plugins/faber/schemas/event.schema.json').properties[property].enum;
    expect(plugin.filter((value) => value !== null)).toEqual(expected);
  });

  it('holds a runner line to the run ID of the state schema', () => {
    const { if: runner, then: rules } = readJson('records/schemas/event.schema.json');
    expect(runner.properties.source.const).toBe('runner');
    expect(rules.properties.run_id.pattern).toBe(readJson('records/schemas/state.schema.json').properties.run_id.pattern);
  });

  it('holds a runner line to the form of a step ID that the SDK and the workflow schema ask for', () => {
    const { then: rules } = readJson('records/schemas/event.schema.json');
    expect(rules.properties.step.pattern).toBe(STEP_ID_PATTERN.source);
    const { definitions } = readJson('plugins/faber/config/workflow.schema.json');
    const patterns = Object.values<{ properties?: { id?: { pattern: string }; prompt?: object } }>(definitions)
      .flatMap(({ properties }) => (properties?.prompt && properties.id ? [properties.id.pattern] : []));
    expect(patterns).toEqual([STEP_ID_PATTERN.source]);
  });

  it('lists every type of event the runner writes', () => {
    const union = /export type RunEventType =([^;]*);/.exec(read('sdk/js/src/state/run-events.ts'))?.[1] ?? '';
    const types = [...union.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(types).toContain('warning');
    expect(readJson('records/schemas/event.schema.json').properties.type.enum).toEqual(expect.arrayContaining(types));
  });

  /** The values of a union of strings that run-events.ts declares */
  function unionValues(name: string): string[] {
    const source = read('sdk/js/src/state/run-events.ts').replace(/\/\*\*[\s\S]*?\*\//g, '');
    const body = new RegExp(`export type ${name} =([^;]*);`).exec(source)?.[1];
    if (!body) throw new Error(`run-events.ts has no type ${name}`);
    return [...body.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  }

  it('lists every warning code, reason and field of a runner line', () => {
    const { properties } = readJson('records/schemas/event.schema.json').then.properties.metadata;
    expect(properties.code.enum).toEqual(unionValues('RunWarningCode'));
    expect(properties.reason.enum).toEqual(
      ['RunRetryReason', 'RunArchiveReason', 'RunSaveReason', 'RunPushReason'].flatMap(unionValues));
    expect(properties.field.enum).toEqual([...RUN_FACT_FIELDS]);
  });

  it('has the reasons of each warning that needs one under its code', () => {
    const rules = JSON.stringify(readJson('records/schemas/event.schema.json').then.allOf);
    for (const name of ['RunRetryReason', 'RunArchiveReason', 'RunSaveReason', 'RunPushReason']) {
      expect(rules).toContain(JSON.stringify({ reason: { enum: unionValues(name) } }));
    }
  });

  it('holds the work of a save to the form of a commit', () => {
    const { RunWork } = readJson('records/schemas/state.schema.json').definitions;
    expect(RunWork.required).toEqual(['commit', 'unsaved']);
    expect(RunWork.properties.commit.pattern).toBe(FACT_FORMS.commit.source);
  });

  it('holds what was archived to the forms of the SDK, as the state schema does', () => {
    const { detail_archive: archive } = readJson('records/schemas/event.schema.json').then.properties.metadata.properties;
    expect(archive.properties.storage.pattern).toBe(FACT_FORMS.storage.source);
    expect(archive.properties.attempts.maxItems).toBe(FACT_LIMITS.attempts);
    expect(archive.properties.attempts.items.properties.step.pattern).toBe(STEP_ID_PATTERN.source);
    const { RunStepDetail } = readJson('records/schemas/state.schema.json').definitions;
    expect(RunStepDetail.required).toEqual(['archived', 'storage']);
    expect(RunStepDetail.properties.storage.pattern).toBe(FACT_FORMS.storage.source);
  });

  /** The body of an interface that the gateway's types.ts declares */
  function gatewayInterface(name: string): string {
    const body = new RegExp(`export interface ${name} \\{([^}]*)\\}`).exec(read('mcp/server/src/types.ts'))?.[1];
    if (!body) throw new Error(`mcp/server/src/types.ts has no interface ${name}`);
    return body;
  }

  it.each([
    ['FaberEvent', undefined],
    ['Artifact', 'artifact'],
    ['EventError', 'error'],
  ])('has the fields of %s, with the same ones required', (name, definition) => {
    const fields = [...gatewayInterface(name).matchAll(/^\s*(\w+)(\??):/gm)];
    const event = readJson('records/schemas/event.schema.json');
    const schema = definition ? event.definitions[definition] : event;
    expect(Object.keys(schema.properties)).toEqual(fields.map((field) => field[1]));
    expect(schema.required).toEqual(fields.filter((field) => !field[2]).map((field) => field[1]));
  });

  it('lists every type of artifact the Event Gateway knows, and no other', () => {
    const union = /^\s*type: ([^;]*);/m.exec(gatewayInterface('Artifact'))?.[1] ?? '';
    const expected = [...union.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(expected.length).toBeGreaterThan(0);
    expect(readJson('records/schemas/event.schema.json').definitions.artifact.properties.type.enum).toEqual(expected);
  });
});
