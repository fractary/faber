/**
 * @fractary/faber - Run Save Setting
 *
 * How a run is saved: the setting `faber.runs.save`, or FABER_RUNS_SAVE in the
 * environment, with which a machine sets it without a config file.
 */

import * as fs from 'fs';
import * as path from 'path';
import { substituteEnvVars } from '@fractary/core/common/yaml-config';
import * as yaml from 'js-yaml';
import { RUN_SAVE_MODES } from '../defaults.js';
import type { RunSaveMode } from '../defaults.js';

/** The variable of the environment that takes the config's place */
export const RUN_SAVE_VARIABLE = 'FABER_RUNS_SAVE';

/** The value of the project's config, as it is there, or undefined when there is none or the config cannot be read */
function configured(projectRoot: string): unknown {
  const file = path.join(projectRoot, '.fractary', 'config.yaml');
  try {
    const config = yaml.load(substituteEnvVars(fs.readFileSync(file, 'utf-8'), false)) as
      { faber?: { runs?: { save?: unknown } | null } | null } | null | undefined;
    return config?.faber?.runs?.save ?? undefined;
  } catch {
    // The archive of detail warns about such a config, and the run goes on
    return undefined;
  }
}

/**
 * How the project or the machine wants runs saved: what `WorkflowExecuteOptions.save`
 * takes. A variable that is set but empty counts as not set.
 * @param projectRoot - Root whose config is read
 * @returns Undefined when nothing sets it, also because the config cannot be read: the run is
 *   then saved on this machine, and the caller says so. Only the variable holds in any case
 * @throws Error if the value is none of the three
 */
export function readRunSave(projectRoot: string, env: NodeJS.ProcessEnv = process.env): RunSaveMode | undefined {
  const variable = env[RUN_SAVE_VARIABLE] || undefined;
  const value = variable ?? configured(projectRoot);
  if (value === undefined) return undefined;
  const mode = RUN_SAVE_MODES.find((each) => each === value);
  if (!mode) throw new Error(`${variable === undefined ? 'faber.runs.save in .fractary/config.yaml' : RUN_SAVE_VARIABLE} must be one of ${RUN_SAVE_MODES.join(', ')}, and not ${JSON.stringify(value)}`);
  return mode;
}
