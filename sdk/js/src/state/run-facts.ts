/**
 * @fractary/faber - Run Facts
 *
 * The facts a run's record holds about the run and its steps: what ran them,
 * what they were given and what their sessions loaded. They come from plugins,
 * workflows, providers and the machine, and the record is committed, so each one
 * is a token of a fixed form. A value that is not in its form is left out: the
 * record then says null, which means not known, and the caller is told which
 * field it was. An entry of a list keeps its place, so a list never looks shorter
 * than it was.
 *
 * The schemas in records/ repeat the forms.
 */

import type { HarnessType } from '../executors/types.js';
import { isStepId } from '../paths.js';
import { isEventPhase, workflowIdForEvent } from './run-events.js';
import type {
  RunContextFile,
  RunDetailArchiveStop,
  RunGivenCommand,
  RunHarness,
  RunStepGiven,
  RunStepKind,
  RunStepRole,
} from './run-state.js';

/** The fields a `fact_not_written` warning can name, as they are called in the record */
export const RUN_FACT_FIELDS = [
  'sdk_version',
  'cli_version',
  'plugins',
  'plugins.name',
  'plugins.version',
  'plugins.commit',
  'inheritance_chain',
  'workflow_hash',
  'harness',
  'provider',
  'model',
  'session_id',
  'given.command',
  'given.context_files',
  'loaded.harness_version',
  'loaded.model',
  'loaded.plugins',
  'loaded.plugins.name',
  'loaded.plugins.version',
  'loaded.plugins.commit',
  'loaded.skills',
  'user',
  'detail_archive.attempts',
] as const;
export type RunFactField = (typeof RUN_FACT_FIELDS)[number];

/** The form of each kind of token. Each has a limit to its length */
export const FACT_FORMS = {
  /** `1.2.3`, with an optional pre-release or build part */
  version: /^[0-9]{1,6}(\.[0-9]{1,6}){1,3}([-+][0-9A-Za-z.+-]{1,40})?$/,
  /** A git commit, SHA-1 or SHA-256 */
  commit: /^([0-9a-f]{40}|[0-9a-f]{64})$/,
  hash: /^sha256:[0-9a-f]{64}$/,
  plugin: /^[a-z0-9][a-z0-9-]{0,99}$/,
  /** A skill, alone or as `plugin:skill` */
  skill: /^([a-z0-9][a-z0-9-]{0,99}:)?[a-z0-9][a-z0-9-]{0,99}$/,
  /** A slash command without its slash, as workflow.schema.json asks for it, alone or as `plugin:command` */
  command: /^([a-z][a-z0-9-]{0,99}:)?[a-z][a-z0-9-]{0,99}$/,
  provider: /^[a-z][a-z0-9-]{0,63}$/,
  /** No slash: a model's name with one cannot be told from a path */
  model: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}(@([0-9]{8}|default|latest))?(\[[a-z0-9]{1,8}\])?$/,
  session: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  /** A path relative to the run's root. No part of it is `.` or `..` */
  path: /^\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}(\/\.?[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}){0,19}$/,
  user: /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/,
  /** The name of a storage in the project's config. Never its address or its folder */
  storage: /^[a-z0-9][a-z0-9_-]{0,63}$/,
} as const;

/** The most entries a list keeps */
export const FACT_LIMITS = { plugins: 100, skills: 500, inheritance_chain: 50, context_files: 20, attempts: 500 } as const;

/** The harnesses a record can name. It does not compile when one of the two types has another */
const HARNESSES: Record<HarnessType, true> & Record<RunHarness, true> = { 'claude-code': true, opencode: true, codex: true, api: true };

/** A Claude Code plugin. What is not known of it is null. Its folder is never named: a path can hold a user's name */
export interface RunPlugin {
  name: string | null;
  version: string | null;
  /** The commit of the repository that holds the plugin. Null too when git does not say whether the folder has changes */
  commit: string | null;
  /** Present and true when the plugin's folder has uncommitted changes that git does not ignore */
  modified?: true;
}

/** What is known of a run when it starts or resumes, beside what the state file says */
export interface RunFacts {
  /** Version of the CLI, when it is the caller */
  cli_version?: string | null;
  /** The plugins the runner passes to every session. A harness can load more */
  plugins?: RunPlugin[] | null;
  /** IDs of the workflow and those it extends */
  inheritance_chain?: ReadonlyArray<string | null> | null;
  /** Hash of the workflow as the executor reads it */
  workflow_hash?: string | null;
}

/** What is known of a step attempt when it starts. The state file and the attempt's event have the same */
export interface RunStepFacts {
  role: RunStepRole;
  kind: RunStepKind;
  /** What the step runs in, which is not always the harness that is configured. Absent for a shell step */
  harness?: RunHarness | null;
  provider: string | null;
  /** Absent for a shell step */
  model?: string | null;
  /** Absent when the step has no session that takes an ID */
  session_id?: string;
  /** Absent for a shell step */
  given?: RunStepGiven;
}

/** What a step's harness reported that it loaded. Null is what it did not report, or what is not known */
export interface RunStepLoaded {
  harness_version: string | null;
  model: string | null;
  plugins: RunPlugin[] | null;
  skills: Array<string | null> | null;
}

/** Called with the field of a value that is left out */
type LeaveOut = (field: RunFactField) => void;

/** A value that is in the form, or null. One that is not there is not known, and no value was left out */
function token(value: unknown, form: RegExp, field: RunFactField, leaveOut: LeaveOut): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && form.test(value)) return value;
  leaveOut(field);
  return null;
}

/** The entries of a list, up to a limit, or null when there is no list */
function entries<T>(value: unknown, limit: number, field: RunFactField, leaveOut: LeaveOut, entry: (each: unknown) => T): T[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    leaveOut(field);
    return null;
  }
  const kept = value.slice(0, limit).map(entry);
  if (value.length > limit) leaveOut(field);
  return kept;
}

function plugins(value: unknown, prefix: '' | 'loaded.', leaveOut: LeaveOut): RunPlugin[] | null {
  return entries(value, FACT_LIMITS.plugins, `${prefix}plugins`, leaveOut, (each) => {
    const { name, version, commit, modified } = (each ?? {}) as Record<string, unknown>;
    return {
      name: token(name, FACT_FORMS.plugin, `${prefix}plugins.name`, leaveOut),
      version: token(version, FACT_FORMS.version, `${prefix}plugins.version`, leaveOut),
      commit: token(commit, FACT_FORMS.commit, `${prefix}plugins.commit`, leaveOut),
      ...(modified === true && { modified }),
    };
  });
}

/** The facts of a run that are in their form */
export function writableRunFacts(
  facts: RunFacts & { sdk_version: string },
  leaveOut: LeaveOut
): Required<RunFacts> & { sdk_version: string | null } {
  const chain = facts.inheritance_chain;
  return {
    sdk_version: token(facts.sdk_version, FACT_FORMS.version, 'sdk_version', leaveOut),
    cli_version: token(facts.cli_version, FACT_FORMS.version, 'cli_version', leaveOut),
    plugins: plugins(facts.plugins, '', leaveOut),
    inheritance_chain: entries(chain, FACT_LIMITS.inheritance_chain, 'inheritance_chain', leaveOut, (id) => {
      const written = workflowIdForEvent(id as string | null);
      if (written === null && id !== null) leaveOut('inheritance_chain');
      return written;
    }),
    workflow_hash: token(facts.workflow_hash, FACT_FORMS.hash, 'workflow_hash', leaveOut),
  };
}

function givenCommand(value: RunGivenCommand | null | undefined, leaveOut: LeaveOut): RunGivenCommand | null {
  if (!value) return null;
  const name = token(value.name, FACT_FORMS.command, 'given.command', leaveOut);
  return name === null ? null : { name, hash: token(value.hash, FACT_FORMS.hash, 'given.command', leaveOut) };
}

/** A file without a path that is in the form is named for what it is, when that is known */
function contextFile(value: unknown, leaveOut: LeaveOut): RunContextFile {
  const { path, name, hash } = (value ?? {}) as Record<string, unknown>;
  const written = token(path, FACT_FORMS.path, 'given.context_files', leaveOut);
  return {
    path: written,
    ...(written === null && name === 'run_settings' && { name }),
    hash: token(hash, FACT_FORMS.hash, 'given.context_files', leaveOut),
  };
}

/** The facts of a step attempt that are in their form */
export function writableStepFacts(facts: RunStepFacts, leaveOut: LeaveOut): RunStepFacts {
  const agent = facts.kind !== 'shell';
  let harness: RunHarness | null = null;
  if (agent && facts.harness !== undefined && facts.harness !== null) {
    if (Object.prototype.hasOwnProperty.call(HARNESSES, facts.harness)) harness = facts.harness;
    else leaveOut('harness');
  }
  const provider = token(facts.provider, FACT_FORMS.provider, 'provider', leaveOut);
  const role = facts.role === 'validator' ? 'validator' : 'maker';
  if (!agent) return { role, kind: 'shell', provider };

  const model = token(facts.model, FACT_FORMS.model, 'model', leaveOut);
  const session = token(facts.session_id, FACT_FORMS.session, 'session_id', leaveOut);
  return {
    role,
    kind: 'agent',
    harness,
    provider,
    model,
    ...(session !== null && { session_id: session }),
    given: {
      command: givenCommand(facts.given?.command, leaveOut),
      context_files: entries(facts.given?.context_files, FACT_LIMITS.context_files, 'given.context_files', leaveOut, (file) =>
        contextFile(file, leaveOut)),
    },
  };
}

/** What a session loaded, as far as it is in its form */
export function writableLoaded(loaded: RunStepLoaded, leaveOut: LeaveOut): RunStepLoaded {
  return {
    harness_version: token(loaded.harness_version, FACT_FORMS.version, 'loaded.harness_version', leaveOut),
    model: token(loaded.model, FACT_FORMS.model, 'loaded.model', leaveOut),
    plugins: plugins(loaded.plugins, 'loaded.', leaveOut),
    skills: entries(loaded.skills, FACT_LIMITS.skills, 'loaded.skills', leaveOut, (name) =>
      token(name, FACT_FORMS.skill, 'loaded.skills', leaveOut)),
  };
}

/** The name of a user, when it is in its form */
export function writableUser(name: string | null | undefined, leaveOut: LeaveOut): string | null {
  return token(name, FACT_FORMS.user, 'user', leaveOut);
}

/** The name of a storage when it is in its form, or null */
export function writableStorageName(name: unknown): string | null {
  return typeof name === 'string' && FACT_FORMS.storage.test(name) ? name : null;
}

/** What a stop archived, without the attempts of steps that the log cannot name: another phase, or an ID from before IDs were checked. Cut to the limit */
export function writableArchiveStop(stop: RunDetailArchiveStop, leaveOut: LeaveOut): RunDetailArchiveStop {
  const { storage, archived, files, attempts } = stop;
  if (!attempts) return { storage, archived, files };
  const named = attempts.filter(({ phase, step }) => isEventPhase(phase) && isStepId(step));
  if (named.length < attempts.length || named.length > FACT_LIMITS.attempts) leaveOut('detail_archive.attempts');
  return { storage, archived, files, attempts: named.slice(0, FACT_LIMITS.attempts) };
}
