/**
 * @fractary/faber - Plan Check
 *
 * Whether the runner can run a plan's workflow and record it. A new run is asked before it
 * has a record, and a plan from a run's save before it is written here.
 */

import { STEP_ID_FORM, STEP_ID_PATTERN, findInvalidStepIds } from '../paths.js';
import { RUN_PHASES, WORKFLOW_ID_FORM, workflowIdForEvent } from './run-events.js';
import { isObject } from './run-progress.js';

/**
 * Why a plan's workflow cannot be run or recorded. An error's message can reach a file, so
 * it names the place and quotes nothing of the plan.
 * @returns What is wrong, with what to change last, such as `… Change the ID`. Undefined when nothing is
 */
export function findPlanFault(workflow: unknown): string | undefined {
  const phases = isObject(workflow) ? workflow.phases : undefined;
  if (!isObject(workflow) || !isObject(phases)) return 'The plan has no phases. Add them';
  const missing = RUN_PHASES.find((name) => !isObject(phases[name]));
  if (missing !== undefined) return `The plan has no phase ${missing}. Add it, with "enabled": false when it is not used,`;
  const all = Object.entries(phases).map(([name, phase], p) => {
    const { enabled, steps } = isObject(phase) ? phase : { enabled: false, steps: null };
    return { name: STEP_ID_PATTERN.test(name) ? name : `number ${p + 1}`, runs: Boolean(enabled) && RUN_PHASES.includes(name), steps };
  });
  const noList = all.find(({ runs, steps }) => !Array.isArray(steps) && (runs || steps !== undefined));
  if (noList) return `Phase ${noList.name} has no list of steps. Add one`;
  const invalidSteps = findInvalidStepIds(phases as Parameters<typeof findInvalidStepIds>[0]);
  if (invalidSteps.length > 0) return `The ID of ${invalidSteps.join(', ')} cannot be in a run's record. ${STEP_ID_FORM}. Change the ID`;
  const noPrompt = all.filter(({ runs }) => runs).flatMap(({ name, steps }) =>
    (steps as Array<{ prompt?: unknown }>).flatMap(({ prompt }, s) => (typeof prompt === 'string' ? [] : [`step ${s + 1} of phase ${name}`])));
  if (noPrompt.length > 0) return `The prompt of ${noPrompt.join(', ')} is missing, or is no text. Change the prompt`;
  const { id } = workflow;
  if (id != null && (typeof id !== 'string' || workflowIdForEvent(id) === null)) {
    return `The workflow's ID cannot be in a run's record. ${WORKFLOW_ID_FORM}. Change "id"`;
  }
  return undefined;
}
