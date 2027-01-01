/**
 * @fractary/faber - Detail Archive Source
 *
 * Finds the storage that a project wants the detail of its runs in: the setting
 * `faber.runs.detail_archive` names an entry under `file.handlers` of
 * `.fractary/config.yaml`, and core's file module makes the storage.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { substituteEnvVars } from '@fractary/core/common/yaml-config';
import { createStorage, sourceConfigToStorageConfig } from '@fractary/core/file';
import type { SourceConfig } from '@fractary/core/file';
import * as yaml from 'js-yaml';
import type { RunDetailArchive } from './run-detail-archive.js';
import { statusOf } from './run-detail.js';

type Fields = Record<string, unknown>;

/** The fields of an object, or none */
function fields(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
}

/** A field that the config has, and not one that every object has */
function own(object: unknown, name: string): unknown {
  return Object.prototype.hasOwnProperty.call(fields(object), name) ? fields(object)[name] : undefined;
}

/**
 * The first value that is set, with the variables of the environment filled in.
 * @throws Error if it is no text, or names a variable that is not set
 */
function text(...values: unknown[]): string | undefined {
  const value = values.find((each) => each !== undefined && each !== null);
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('A setting that should be text is not');
  return value.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
    const filled = process.env[name];
    if (!filled) throw new Error(`The environment variable ${name} is not set`);
    return filled;
  });
}

function needed(what: string, value: string | undefined): string {
  if (!value) throw new Error(`${what} is not set`);
  return value;
}

/** Settings that say where files go, and that core's file module takes from no entry, without `_` and in lower case */
const PLACE_SETTINGS = new Set(['endpoint', 'endpointurl', 'apiendpoint', 'host', 'hostname', 'url', 'baseurl', 'jurisdiction']);

/** @throws Error if an entry asks for a place that its storage would not be at */
function refuseOtherPlace(source: Fields): void {
  const names = [...Object.entries(source), ...Object.entries(fields(source.auth)), ...Object.entries(fields(source.local))]
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name]) => name);
  const refused = names.find((name) => PLACE_SETTINGS.has(name.replace(/[_-]/g, '').toLowerCase()))
    // A local storage has no prefix: the files would be in base_path itself
    ?? (source.type === 'local' ? names.find((name) => name === 'prefix') : undefined);
  if (refused) throw new Error(`The setting ${refused} is not supported`);
}

/**
 * An entry of `file.handlers` as core's file module expects it. Core's config writes
 * the fields in snake_case, and the module has them in camelCase: both are read.
 */
function toSourceConfig(entry: unknown, root: string): SourceConfig {
  const source = fields(entry);
  refuseOtherPlace(source);
  const auth = fields(source.auth);
  const bucket = (): string => needed('bucket', text(source.bucket));
  switch (source.type) {
    case 'local': {
      const local = fields(source.local);
      return { type: 'local', local: { basePath: path.resolve(root, needed('local.base_path', text(local.base_path, local.basePath))) } };
    }
    case 's3':
      return {
        type: 's3',
        bucket: bucket(),
        region: text(source.region),
        prefix: text(source.prefix),
        ...(source.auth != null && {
          auth: {
            profile: text(auth.profile),
            accessKeyId: text(auth.access_key_id, auth.accessKeyId),
            secretAccessKey: text(auth.secret_access_key, auth.secretAccessKey),
          },
        }),
      };
    case 'r2':
      return {
        type: 'r2',
        bucket: bucket(),
        prefix: text(source.prefix),
        // Core's own setup writes the account under auth
        accountId: needed('account_id', text(source.account_id, source.accountId, auth.account_id, auth.accountId)),
        auth: {
          accessKeyId: needed('auth.access_key_id', text(auth.access_key_id, auth.accessKeyId)),
          secretAccessKey: needed('auth.secret_access_key', text(auth.secret_access_key, auth.secretAccessKey)),
        },
      };
    case 'gcs':
      return {
        type: 'gcs',
        bucket: bucket(),
        prefix: text(source.prefix),
        region: text(source.region),
        projectId: text(source.project_id, source.projectId),
        auth: { keyFilePath: text(auth.key_file_path, auth.keyFilePath) },
      };
    case 'gdrive':
      // Core keeps a file's name there and not its path, so each transcript would replace the one before
      throw new Error('Google Drive cannot keep files of the same name apart');
    default:
      throw new Error('The type of the storage is not known');
  }
}

/** The storage of an entry. Nothing is made before the first write, such as the folder of a local one */
function openSource(name: string, entry: unknown, root: string): RunDetailArchive {
  const source = toSourceConfig(entry, root);
  const config = sourceConfigToStorageConfig(source);
  // Without what signs in to it: new keys do not make it another place
  const place = { ...source, auth: undefined };
  let storage: ReturnType<typeof createStorage> | undefined;
  return {
    name,
    // Core's cloud storages answer to every name, `then` too, so one must never be what a promise gives
    storage: { write: (id, content) => (storage ??= createStorage(config)).write(id, content) },
    ...(source.local && { localDir: source.local.basePath }),
    target: `sha256:${createHash('sha256').update(JSON.stringify(place)).digest('hex')}`,
  };
}

/**
 * Where a project wants the detail of its runs: what `WorkflowExecuteOptions.detailArchive`
 * takes. It never throws. What is wrong is in the result's `problem`, and the run warns about it.
 * @param projectRoot - Root whose config is read. A local storage's folder is relative to it
 * @returns Undefined when the config names no storage, and when there is no config
 */
export function readDetailArchive(projectRoot: string): RunDetailArchive | undefined {
  const file = path.join(projectRoot, '.fractary', 'config.yaml');
  let config: unknown;
  let name: unknown;
  try {
    if (!statusOf(file)) return undefined;
    config = yaml.load(substituteEnvVars(fs.readFileSync(file, 'utf-8'), false));
    name = fields(fields(fields(config).faber).runs).detail_archive;
  } catch (error) {
    return { name: '', problem: 'config_not_readable', error: error instanceof Error ? error.message : String(error) };
  }
  if (name === undefined || name === null) return undefined;

  // The run refuses a name that is not in its form, whatever is found under it
  if (typeof name !== 'string') return { name: name as string, problem: 'source_not_found' };
  const { handlers, sources } = fields(fields(config).file);
  const entry = own(handlers, name) ?? own(sources, name);
  if (entry === undefined || entry === null) return { name, problem: 'source_not_found' };
  try {
    return openSource(name, entry, projectRoot);
  } catch (error) {
    return { name, problem: 'source_not_usable', error: error instanceof Error ? error.message : String(error) };
  }
}
