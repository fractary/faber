/**
 * @fractary/faber - Executor Facts
 *
 * Finds by code what a run's record says about the run and its steps: hashes of
 * the workflow and of the files a step was given, and the commit of a plugin.
 * Nothing here throws, whatever it is given, and nothing here returns the path of
 * a folder: what is not found is null. The store checks the form of each value before it writes it
 * (state/run-facts.ts).
 */

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gitEnvironment } from '../state/run-detail.js';
import { FACT_LIMITS, writableLoaded } from '../state/run-facts.js';
import type { RunFactField, RunPlugin, RunStepLoaded } from '../state/run-facts.js';
import type { RunContextFile, RunGivenCommand, RunStepGiven } from '../state/run-state.js';
import { toExecutorWorkflow } from './plan-workflow.js';
import type { ExecutorWorkflow } from './plan-workflow.js';
import type { SessionFile } from './types.js';

/** Longest that git may take to answer */
const GIT_TIMEOUT_MS = 10_000;
/** Largest file that is hashed: 10 MiB */
const MAX_HASHED_BYTES = 10 * 1024 * 1024;
/** Largest plugin manifest that is read: 256 KiB */
const MAX_MANIFEST_BYTES = 256 * 1024;

/** A slash command at the start of a prompt: its first word, without the slash */
const SLASH_COMMAND = /^\/(\S+)/;

function sha256(content: string | Buffer): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** What a lookup finds, or undefined when it throws */
export function found<T>(lookup: () => T): T | undefined {
  try {
    return lookup();
  } catch {
    return undefined;
  }
}

/**
 * What a lookup finds for each entry of a list that is not longer than its record
 * may be. One more entry, which is not looked up, tells the store that there were more.
 */
function foundForEach<T>(list: unknown[], limit: number, unknown: T, lookup: (each: unknown) => T): T[] {
  return list.slice(0, limit + 1).map((each, i) => (i < limit ? found(() => lookup(each)) ?? unknown : unknown));
}

/**
 * The content of a regular file of at most `limit` bytes. Undefined for anything
 * else: a pipe would block the run, and a device has no end.
 */
function readRegularFile(file: string, limit: number): Buffer | undefined {
  return found(() => {
    if (!fs.statSync(file).isFile()) return undefined;
    // The file can be another one by now: without this flag, to open a pipe waits for its writer
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) return undefined;
      // One byte more than it should have, to see a file that grows
      const content = Buffer.alloc(stat.size + 1);
      let length = 0;
      for (let read = -1; read !== 0 && length < content.length; length += read) {
        read = fs.readSync(fd, content, length, content.length - length, null);
      }
      return length > stat.size ? undefined : content.subarray(0, length);
    } finally {
      fs.closeSync(fd);
    }
  });
}

/**
 * The hash of a file, or null when it cannot be read or is too large.
 * @param folder - When given, a file whose real path is outside this folder is
 *   not hashed: the hash would confirm what a file elsewhere holds
 */
function fileHash(file: string, folder?: string): string | null {
  const real = found(() => fs.realpathSync(file));
  if (real === undefined) return null;
  if (folder !== undefined && found(() => pathInside(fs.realpathSync(folder), real)) == null) return null;
  const content = readRegularFile(real, MAX_HASHED_BYTES);
  return content === undefined ? null : sha256(content);
}

/** JSON with the keys of every object in order, so that equal values give one text */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const fields = value as Record<string, unknown>;
  return `{${Object.keys(fields).sort().map((key) => `${JSON.stringify(key)}:${sortedJson(fields[key])}`).join(',')}}`;
}

/** The hash of a workflow as the executor reads it, or null when it is no JSON */
export function workflowHash(workflow: ExecutorWorkflow): string | null {
  // As JSON first: a plan read from disk and the workflow it was made from are then the same
  return found(() => sha256(sortedJson(JSON.parse(JSON.stringify(toExecutorWorkflow(workflow)))))) ?? null;
}

/**
 * What git prints for a question about a folder, or null when it has no answer.
 *
 * A repository's config can name programs that git starts. The file system monitor
 * is turned off here. A filter of the folder's files (`filter.<name>.clean`) can
 * still run when git looks for changes: without it, git would answer wrongly.
 */
function git(dir: string, ...args: string[]): string | null {
  return found(() => {
    const { status, stdout } = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: dir, env: gitEnvironment(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS,
    });
    return status === 0 ? stdout : null;
  }) ?? null;
}

/**
 * The commit of the repository a folder is in, and whether the folder has changes
 * since. The commit is null when it does not hold the folder, and when git does not
 * say whether there are changes: alone, it would say that there are none.
 */
function folderCommit(dir: string): Pick<RunPlugin, 'commit' | 'modified'> {
  const commit = git(dir, 'rev-parse', 'HEAD', 'HEAD:./')?.split('\n')[0] ?? null;
  const changes = commit === null ? null : git(dir, 'status', '--porcelain', '--', '.');
  return { commit: changes === null ? null : commit, ...(changes && { modified: true as const }) };
}

/** What a plugin's manifest says, as it is there */
function manifest(dir: string): { name?: unknown; version?: unknown } {
  const value = found((): unknown => {
    const content = readRegularFile(path.join(dir, '.claude-plugin', 'plugin.json'), MAX_MANIFEST_BYTES);
    return content && JSON.parse(content.toString('utf-8'));
  });
  return typeof value === 'object' && value !== null ? value : {};
}

/** A plugin of which nothing is known */
const UNKNOWN_PLUGIN: RunPlugin = { name: null, version: null, commit: null };

/** The plugins that the runner passes to sessions, by their folders, or null when it passes none */
export function pluginFacts(dirs: string[] | undefined, root: string): RunPlugin[] | null {
  if (!Array.isArray(dirs)) return null;
  return foundForEach(dirs, FACT_LIMITS.plugins, UNKNOWN_PLUGIN, (each) => {
    const dir = path.resolve(root, each as string);
    const { name, version } = manifest(dir);
    return { name: (name ?? null) as string | null, version: (version ?? null) as string | null, ...folderCommit(dir) };
  });
}

/**
 * The hash of the file of a slash command, or of the skill of that name.
 * @param dir - Folder that holds `commands/` and `skills/`
 * @param folder - Folder that the file must be in
 */
function commandHash(dir: string, name: string, folder: string): string | null {
  const file = [path.join(dir, 'commands', `${name}.md`), path.join(dir, 'skills', name, 'SKILL.md')].find((each) => fs.existsSync(each));
  return file === undefined ? null : fileHash(file, folder);
}

/**
 * The slash command a prompt starts with. `plugin:name` is looked up in the
 * plugin of that name among those the runner passes, and a plain `name` in the
 * project's `.claude/`. Null when the prompt is prose.
 */
function givenCommand(prompt: string, root: string, pluginDirs: string[] | undefined): RunGivenCommand | null {
  const command = SLASH_COMMAND.exec(prompt.trim())?.[1];
  if (command === undefined) return null;
  const [name, plugin] = command.split(':').reverse();
  // A name that is in no form is left out by the store. It is never part of a path
  if (!/^[a-z0-9-]+$/.test(name)) return { name: command, hash: null };
  if (plugin === undefined) return { name: command, hash: commandHash(path.join(root, '.claude'), name, root) };
  const dirs = (Array.isArray(pluginDirs) ? pluginDirs : []).flatMap((dir) => found(() => path.resolve(root, dir)) ?? []);
  const dir = dirs.find((each) => manifest(each).name === plugin);
  return { name: command, hash: dir === undefined ? null : commandHash(dir, name, dir) };
}

/** A path relative to a folder, with forward slashes, or null when it is not inside the folder */
function pathInside(root: string, file: string): string | null {
  const relative = path.relative(root, file);
  if (relative === '' || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return null;
  return relative.split(path.sep).join('/');
}

/**
 * What an agent step is given: its command, and the files the runner names for its session.
 * @param files - The session's files as its executor lists them. Anything but a list is not known
 */
export function givenFacts(prompt: string, root: string, pluginDirs: string[] | undefined, files: unknown): RunStepGiven {
  const unknown: RunContextFile = { path: null, hash: null };
  return {
    command: found(() => givenCommand(prompt, root, pluginDirs)) ?? null,
    context_files: !Array.isArray(files) ? null : foundForEach(files, FACT_LIMITS.context_files, unknown, (each) => {
      const { file, name } = each as SessionFile;
      // The caller of the run names its settings file, so that one may be anywhere
      return { path: pathInside(root, file), ...(name && { name }), hash: fileHash(file, name === 'run_settings' ? undefined : root) };
    }),
  };
}

/**
 * What the first message of an Agent SDK session reports that the harness loaded.
 * Names and versions are the plugin author's text, so only those in their form are
 * kept, and a plugin's folder becomes its commit: that of now, because a step
 * before this one can have changed the plugin.
 * @returns What was loaded, and the fields that had a value which was left out.
 *   Undefined when the message could not be read
 */
export function loadedFacts(message: Record<string, unknown>): { loaded: RunStepLoaded; notWritten: RunFactField[] } | undefined {
  return found(() => {
    const commits = new Map<string, ReturnType<typeof folderCommit>>();
    const commitOf = (dir: unknown): ReturnType<typeof folderCommit> => {
      if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { commit: null };
      const commit = commits.get(dir) ?? folderCommit(dir);
      commits.set(dir, commit);
      return commit;
    };
    const plugins = !Array.isArray(message.plugins)
      ? message.plugins
      : foundForEach(message.plugins, FACT_LIMITS.plugins, UNKNOWN_PLUGIN, (each) => {
        const { name, version, path: dir } = each as Record<string, unknown>;
        return { name, version, ...commitOf(dir) } as RunPlugin;
      });
    const notWritten = new Set<RunFactField>();
    const loaded = writableLoaded(
      { harness_version: message.claude_code_version, model: message.model, plugins, skills: message.skills } as RunStepLoaded,
      (field) => notWritten.add(field)
    );
    return { loaded, notWritten: [...notWritten] };
  });
}
