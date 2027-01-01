/**
 * @fractary/faber - Executor Facts
 *
 * Finds by code what a run's record says about the run and its steps: hashes of
 * the workflow and of the files a step was given, and the commit of a plugin.
 * Nothing here throws, and nothing here returns the path of a folder: what is not
 * found is null. The store checks the form of each value before it writes it
 * (state/run-facts.ts).
 */

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gitEnvironment } from '../state/run-detail.js';
import { writableLoaded } from '../state/run-facts.js';
import type { RunFactField, RunPlugin, RunStepLoaded } from '../state/run-facts.js';
import type { RunContextFile, RunGivenCommand, RunStepGiven } from '../state/run-state.js';
import { toExecutorWorkflow } from './plan-workflow.js';
import type { ExecutorWorkflow } from './plan-workflow.js';
import type { SessionFile } from './types.js';

/** Longest that git may take to answer */
const GIT_TIMEOUT_MS = 10_000;

/** A slash command at the start of a prompt: its first word, without the slash */
const SLASH_COMMAND = /^\/(\S+)/;

function sha256(content: string | Buffer): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** The hash of a file, or null when it cannot be read */
function fileHash(file: string): string | null {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null;
  }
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
  try {
    // As JSON first: a plan read from disk and the workflow it was made from are then the same
    return sha256(sortedJson(JSON.parse(JSON.stringify(toExecutorWorkflow(workflow)))));
  } catch {
    return null;
  }
}

/** What git prints for a question about a folder, or null when it has no answer */
function git(dir: string, ...args: string[]): string | null {
  const { status, stdout } = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd: dir, env: gitEnvironment(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS,
  });
  return status === 0 ? stdout : null;
}

/** The commit of the repository a folder is in, or null when that commit does not hold the folder */
function folderCommit(dir: string): string | null {
  return git(dir, 'rev-parse', 'HEAD', 'HEAD:./')?.split('\n')[0] ?? null;
}

/** What a plugin's manifest says, as it is there */
function manifest(dir: string): { name?: unknown; version?: unknown } {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf-8'));
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return {};
  }
}

/** The plugin in a folder that the runner passes to sessions */
export function pluginFacts(dir: string): RunPlugin {
  const { name, version } = manifest(dir);
  const head = folderCommit(dir);
  const changes = head === null ? null : git(dir, 'status', '--porcelain', '--', '.');
  return {
    name: (name ?? null) as string | null,
    version: (version ?? null) as string | null,
    // Without an answer about changes, the commit alone would say that there are none
    commit: changes === null ? null : head,
    ...(changes && { modified: true as const }),
  };
}

/** The file of a slash command, or of the skill of that name, in a folder that holds `commands/` and `skills/` */
function commandHash(dir: string, name: string): string | null {
  return fileHash(path.join(dir, 'commands', `${name}.md`)) ?? fileHash(path.join(dir, 'skills', name, 'SKILL.md'));
}

/**
 * The slash command a prompt starts with. `plugin:name` is looked up in the
 * plugin of that name among those the runner passes, and a plain `name` in the
 * project's `.claude/`. Null when the prompt is prose.
 */
function givenCommand(prompt: string, root: string, pluginDirs: string[]): RunGivenCommand | null {
  const command = SLASH_COMMAND.exec(prompt.trim())?.[1];
  if (command === undefined) return null;
  const [name, plugin] = command.split(':').reverse();
  // A name that is in no form is left out by the store. It is never part of a path
  if (!/^[a-z0-9-]+$/.test(name)) return { name: command, hash: null };
  const dir = plugin === undefined ? path.join(root, '.claude') : pluginDirs.find((each) => manifest(each).name === plugin);
  return { name: command, hash: dir === undefined ? null : commandHash(dir, name) };
}

/** A path relative to a folder, with forward slashes, or null when it is not inside the folder */
function pathInside(root: string, file: string): string | null {
  const relative = path.relative(root, file);
  if (relative === '' || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return null;
  return relative.split(path.sep).join('/');
}

/** What an agent step is given: its command, and the files the runner names for its session */
export function givenFacts(
  prompt: string,
  root: string,
  pluginDirs: string[],
  files: SessionFile[] | undefined
): RunStepGiven {
  const contextFiles = files?.map(({ file, name }): RunContextFile => (
    { path: pathInside(root, file), ...(name && { name }), hash: fileHash(file) }
  ));
  return { command: givenCommand(prompt, root, pluginDirs), context_files: contextFiles ?? null };
}

/** The commits of the plugins that sessions of this process reported, by folder */
const loadedCommits = new Map<string, string | null>();

/**
 * What the first message of an Agent SDK session reports that the harness loaded.
 * Names and versions are the plugin author's text, so only those in their form are
 * kept, and a plugin's folder becomes its commit.
 * @returns What was loaded, and the fields that had a value which was left out
 */
export function loadedFacts(message: Record<string, unknown>): { loaded: RunStepLoaded; notWritten: RunFactField[] } | undefined {
  try {
    const reported = message.plugins;
    const plugins = Array.isArray(reported)
      ? reported.map((each: unknown) => {
        const { name, version, path: dir } = (each ?? {}) as Record<string, unknown>;
        return { name, version, commit: typeof dir === 'string' ? loadedCommit(dir) : null };
      })
      : reported;
    const notWritten = new Set<RunFactField>();
    const loaded = writableLoaded(
      { harness_version: message.claude_code_version, model: message.model, plugins, skills: message.skills } as RunStepLoaded,
      (field) => notWritten.add(field)
    );
    return { loaded, notWritten: [...notWritten] };
  } catch {
    return undefined;
  }
}

function loadedCommit(dir: string): string | null {
  let commit = loadedCommits.get(dir);
  if (commit === undefined) {
    commit = folderCommit(dir);
    loadedCommits.set(dir, commit);
  }
  return commit;
}
