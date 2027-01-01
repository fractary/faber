/**
 * @fractary/faber - Detail Archive Source Tests
 *
 * Reads `faber.runs.detail_archive` and the entry it names from a project's
 * config, and makes core's file storage from it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readDetailArchive } from '../detail-archive-source.js';

const MARKER = 'purple-walrus';

describe('readDetailArchive', () => {
  let dir: string;
  let root: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-archive-source-')));
    root = path.join(dir, 'root');
    fs.mkdirSync(path.join(root, '.fractary'), { recursive: true });
  });

  afterEach(() => {
    delete process.env.FABER_TEST_ARCHIVE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const configure = (text: string): void => fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), text);
  const configureSource = (source: unknown, list = 'handlers'): void =>
    configure(JSON.stringify({ faber: { runs: { detail_archive: 'run-detail' } }, file: { schema_version: '2.0', [list]: { 'run-detail': source } } }));

  it('is undefined when nothing asks for an archive', () => {
    expect(readDetailArchive(root)).toBeUndefined();
    for (const config of ['', 'faber:\n', 'faber:\n  runs:\n    path: runs\n', 'faber:\n  runs:\n    detail_archive:\n', 'file:\n  handlers:\n    logs-archive:\n      type: local\n']) {
      configure(config);
      expect(readDetailArchive(root)).toBeUndefined();
    }
  });

  it.each([
    ['as core writes it', 'handlers', { type: 'local', local: { base_path: '../store' } }],
    ['under sources', 'sources', { type: 'local', local: { base_path: '../store' } }],
    ['as the file module has it', 'handlers', { type: 'local', local: { basePath: '../store' } }],
  ])('makes storage of a local source %s, in a folder relative to the root', async (_label, list, source) => {
    configureSource(source, list);
    const archive = readDetailArchive(root);
    expect(archive).toMatchObject({ name: 'run-detail', localDir: path.join(dir, 'store') });
    expect(archive?.problem).toBeUndefined();
    // Nothing is made before the first write: the folder is checked at each stop
    expect(fs.existsSync(path.join(dir, 'store'))).toBe(false);
    await archive?.storage?.write('runs/a/b.txt', Buffer.from('content'));
    expect(fs.readFileSync(path.join(dir, 'store', 'runs', 'a', 'b.txt'), 'utf-8')).toBe('content');
  });

  it('counts the setting in a config of the old format too', () => {
    configure('faber:\n  workflow:\n    config_path: w\n  runs:\n    detail_archive: run-detail\nfile:\n  handlers:\n    run-detail:\n      type: local\n      local:\n        base_path: ../store\n');
    expect(readDetailArchive(root)).toMatchObject({ name: 'run-detail', localDir: path.join(dir, 'store') });
  });

  it('fills in variables of the environment', () => {
    process.env.FABER_TEST_ARCHIVE = path.join(dir, 'from-env');
    configureSource({ type: 'local', local: { base_path: '${FABER_TEST_ARCHIVE}' } });
    expect(readDetailArchive(root)?.localDir).toBe(path.join(dir, 'from-env'));
  });

  it.each<[string, unknown]>([
    ['s3', { type: 's3', bucket: 'b', region: 'eu-west-1', prefix: 'p/', local: { base_path: 'logs' } }],
    ['r2, with its account where core writes it', { type: 'r2', bucket: 'b', auth: { accountId: 'a', access_key_id: 'i', secret_access_key: 's' } }],
    ['gcs', { type: 'gcs', bucket: 'b', project_id: 'p' }],
  ])('makes storage of %s, whose package is missing until it is used', async (_type, source) => {
    configureSource(source);
    const archive = readDetailArchive(root);
    expect(archive).toMatchObject({ name: 'run-detail', storage: expect.anything() });
    expect(archive?.localDir).toBeUndefined();
    await expect(archive?.storage?.write('a', 'b')).rejects.toThrow(/not available/);
  });

  it('tells two places apart under one name, and does not hold what it read', () => {
    const at = (bucket: string): string | undefined => {
      configureSource({ type: 's3', bucket });
      return readDetailArchive(root)?.target;
    };
    expect(at('one')).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(at('one')).toBe(at('one'));
    expect(at('one')).not.toBe(at('two'));
  });

  it('says that the source is not there', () => {
    configure('faber:\n  runs:\n    detail_archive: run-detail\nfile:\n  handlers:\n    logs-archive:\n      type: local\n');
    expect(readDetailArchive(root)).toMatchObject({ name: 'run-detail', problem: 'source_not_found' });
    // Nor is a name that every object has
    configure('faber:\n  runs:\n    detail_archive: constructor\nfile:\n  handlers: {}\n');
    expect(readDetailArchive(root)).toMatchObject({ name: 'constructor', problem: 'source_not_found' });
    configure('faber:\n  runs:\n    detail_archive: run-detail\n');
    expect(readDetailArchive(root)).toMatchObject({ problem: 'source_not_found' });
  });

  it.each<[string, unknown]>([
    ['no object', MARKER],
    ['a list', []],
    ['a type that is not known', { type: MARKER }],
    ['no type', { bucket: 'b' }],
    ['a local source without a folder', { type: 'local' }],
    ['a folder of the wrong type', { type: 'local', local: { base_path: 7 } }],
    ['no bucket', { type: 's3' }],
    ['a bucket of the wrong type', { type: 's3', bucket: [MARKER] }],
    ['a variable that is not set', { type: 'local', local: { base_path: '${FABER_TEST_ARCHIVE}/x' } }],
    ['r2 without its keys', { type: 'r2', bucket: 'b', account_id: 'a' }],
    // Core would write to another place than the entry says
    ['another server', { type: 's3', bucket: 'b', endpoint: 'https://minio.example.invalid' }],
    ['another server, under auth', { type: 's3', bucket: 'b', auth: { endpoint_url: 'https://minio.example.invalid' } }],
    ['a jurisdiction', { type: 'r2', bucket: 'b', jurisdiction: 'eu', account_id: 'a', auth: { access_key_id: 'i', secret_access_key: 's' } }],
    ['a local source with a prefix', { type: 'local', prefix: 'x/', local: { base_path: '../store' } }],
    // Core's Google Drive storage keeps a file's name only: each transcript would replace the one before
    ['gdrive', { type: 'gdrive', folder_id: 'f' }],
  ])('says that the source cannot be used: %s', (_label, source) => {
    configureSource(source);
    const archive = readDetailArchive(root);
    expect(archive).toMatchObject({ name: 'run-detail', problem: 'source_not_usable' });
    expect(archive?.storage).toBeUndefined();
  });

  it.each([['[a]'], ['7'], ['{a: 1}'], ['"<b>x</b>"']])('hands on a name that is not in form, for the run to refuse: %s', (name) => {
    configure(`faber:\n  runs:\n    detail_archive: ${name}\n`);
    expect(readDetailArchive(root)).toMatchObject({ problem: 'source_not_found' });
  });

  it('takes a setting that is null as not set', () => {
    configureSource({ type: 's3', bucket: 'b', endpoint: null });
    expect(readDetailArchive(root)?.problem).toBeUndefined();
  });

  it('is undefined, on every version of Node, when a file is in the place of the config\'s folder', () => {
    fs.rmSync(path.join(root, '.fractary'), { recursive: true });
    fs.writeFileSync(path.join(root, '.fractary'), '');
    expect(readDetailArchive(root)).toBeUndefined();
  });

  it('says that the config cannot be read, which may ask for an archive', () => {
    configure('faber: [');
    expect(readDetailArchive(root)).toMatchObject({ problem: 'config_not_readable' });
    fs.rmSync(path.join(root, '.fractary', 'config.yaml'));
    fs.symlinkSync(path.join(dir, 'gone.yaml'), path.join(root, '.fractary', 'config.yaml'));
    expect(readDetailArchive(root)).toMatchObject({ problem: 'config_not_readable' });
  });
});
