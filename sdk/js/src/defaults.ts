/**
 * @fractary/faber - Default Configuration Values
 *
 * Hardcoded defaults for FABER configuration.
 * These values are used when not specified in the project config.
 */

import { substituteEnvVars } from '@fractary/core/common/yaml-config';

import type { AutonomyLevel } from './types.js';

/**
 * Default paths for FABER artifacts and state
 */
export const FABER_PATHS = {
  /** Directory containing workflow manifest and definition files */
  workflows: '.fractary/faber/workflows',
  /** Directory for workflow run artifacts (logs, state, manifests) */
  runs: '.fractary/faber/runs',
  /** Project-level changelog file */
  changelog: '.fractary/changelog.ndjson',
} as const;

/** How a run can be saved, as `faber.runs.save` and FABER_RUNS_SAVE name it */
export const RUN_SAVE_MODES = ['local', 'push', 'required'] as const;

/**
 * What `faber.runs.save` in a config says, for every reader of one: a `${VAR}` in it is
 * filled in, and null and empty text say nothing. Any other value is given back as it is
 */
export function runSaveValue(value: unknown): unknown {
  const filled = typeof value === 'string' ? substituteEnvVars(value, false) : value;
  return filled === null || filled === '' ? undefined : filled;
}

/**
 * `local` writes a run's git ref and pushes nothing. `push` also pushes it, and goes on
 * when that fails. `required` starts no step until the last save is on the code host
 */
export type RunSaveMode = (typeof RUN_SAVE_MODES)[number];

/**
 * Default logging configuration
 * These are hardcoded and no longer configurable via config file
 */
export const FABER_LOGGING = {
  /** Always use the logs plugin for workflow logging */
  useLogsPlugin: true,
  /** Log type for workflow executions */
  logType: 'workflow' as const,
  /** Default log level */
  logLevel: 'info' as const,
} as const;

/**
 * Default workflow settings
 */
export const FABER_WORKFLOW = {
  /** Default workflow ID when not specified */
  defaultWorkflow: 'default',
  /** Default autonomy level */
  autonomy: 'guarded' as AutonomyLevel,
} as const;

/**
 * Workflow manifest filename
 */
export const WORKFLOW_MANIFEST_FILENAME = 'workflows.yaml';

/**
 * Combined FABER defaults for easy access
 */
export const FABER_DEFAULTS = {
  logging: FABER_LOGGING,
  workflow: FABER_WORKFLOW,
  paths: FABER_PATHS,
  manifestFilename: WORKFLOW_MANIFEST_FILENAME,
} as const;
