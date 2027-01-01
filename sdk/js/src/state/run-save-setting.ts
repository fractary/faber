/**
 * @fractary/faber - Run Save Setting
 *
 * How a run is saved: the setting `faber.runs.save`, or FABER_RUNS_SAVE in the
 * environment, with which a machine sets it without a config file.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { RUN_SAVE_MODES, runSaveValue } from '../defaults.js';
import type { RunSaveMode } from '../defaults.js';
import { mainCheckoutRoots } from './approver-name.js';
import { statusOf } from './run-detail.js';

/** The variable of the environment that takes the config's place */
export const RUN_SAVE_VARIABLE = 'FABER_RUNS_SAVE';

/** How a run is saved, and what says so */
export interface RunSaveSetting {
  /** What `WorkflowExecuteOptions.save` takes */
  mode: RunSaveMode;
  /** `default` when nothing sets it, and `unreadable` when a config is there that cannot be read */
  from: 'environment' | 'config' | 'default' | 'unreadable';
}

/**
 * What a config that cannot be read means, which may say `required`: the run goes on,
 * its record stays on this machine, and the caller says so. To refuse the run
 * instead, throw here.
 */
function unreadable(): RunSaveSetting {
  return { mode: 'local', from: 'unreadable' };
}

/**
 * The project's config: the one of the plan's own root, or, when a linked worktree has none
 * because git does not track it, the one of the same project in the main checkout. No other
 * folder's config counts, such as that of the repository's root for a project in a subfolder:
 * a run there says the same in the main checkout, and nothing is pushed that its own config
 * does not ask for.
 * @throws Error when git does not say where that is
 */
function configFile(projectRoot: string): string | undefined {
  const inRoot = (root: string): string => path.join(root, '.fractary', 'config.yaml');
  // A link to a config that is gone is not the same as no config
  if (statusOf(inRoot(projectRoot))) return inRoot(projectRoot);
  // The first is this project's own root there
  return mainCheckoutRoots(projectRoot).slice(0, 1).map(inRoot).find((file) => statusOf(file));
}

/** A section of the config, empty when it is absent. @throws Error when it is something else */
function section(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('It is not a section');
  return value as Record<string, unknown>;
}

/**
 * How the project or the machine wants runs saved. A variable that is set but empty
 * counts as not set.
 * @param projectRoot - Root that the run's plan belongs to
 * @throws Error if the value is none of the three
 */
export function readRunSave(projectRoot: string, env: NodeJS.ProcessEnv = process.env): RunSaveSetting {
  const variable = env[RUN_SAVE_VARIABLE];
  if (variable) return { mode: knownMode(variable, RUN_SAVE_VARIABLE), from: 'environment' };
  let value: unknown;
  try {
    const file = configFile(projectRoot);
    if (file === undefined) return { mode: 'local', from: 'default' };
    value = runSaveValue(section(section(section(yaml.load(fs.readFileSync(file, 'utf-8'))).faber).runs).save);
  } catch {
    return unreadable();
  }
  if (value === undefined) return { mode: 'local', from: 'default' };
  return { mode: knownMode(value, 'faber.runs.save in .fractary/config.yaml'), from: 'config' };
}

function knownMode(value: unknown, name: string): RunSaveMode {
  const mode = RUN_SAVE_MODES.find((each) => each === value);
  if (!mode) throw new Error(`${name} must be one of ${RUN_SAVE_MODES.join(', ')}, and not ${JSON.stringify(value)}`);
  return mode;
}
