/**
 * @fractary/faber - Run Progress
 *
 * How the record of a run in a working tree stands to the one in its last save. The event
 * logs say which of the two went on from the other. Of the states, one thing is asked: whether
 * the one here is from before a step that the save has as completed. What else differs can be
 * the work of a session, which starts steps again and sets them back, so it decides nothing.
 * The restore (run-restore.ts) and the start (run-save.ts) both ask here, so that they never
 * disagree.
 */

import { compareLogs, plainText } from './run-ref.js';
import type { SessionSteps } from './run-ref.js';

/** What is to become of a record here, next to the last save */
export type RecordStanding =
  /** It is the one in the save, or goes on from it */
  | 'goes_on'
  /** Its log lacks lines of the save, or is not here */
  | 'log_behind'
  /** Its log is the one in the save, or longer, and its state is older and lacks completed steps */
  | 'state_behind'
  /** The two logs went on in different ways */
  | 'logs_differ';

/** A record as far as it is compared: the state as it was read, and the text of the log */
export interface ComparedRecord {
  state: unknown;
  log: string;
  /** What sessions wrote into the run's own folder of events. A save has none */
  session?: SessionSteps;
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown): Array<[string, Record<string, unknown>]> =>
  Object.entries(isObject(value) ? value : {}).filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1]));

/** The steps that a state has with one of these statuses, each as `phase:step`. A state that is none has none */
const stepsWith = (state: unknown, ...statuses: unknown[]): Set<string> => new Set(objects(isObject(state) ? state.phases : undefined).flatMap(([phase, { steps }]) =>
  objects(steps).filter(([, { status }]) => statuses.includes(status)).map(([id]) => `${phase}:${id}`)));
const completedSteps = (state: unknown): Set<string> => stepsWith(state, 'completed');
/** Those that do not run any more */
const settledSteps = (state: unknown): Set<string> => stepsWith(state, 'completed', 'skipped');
/** The steps that are in no such set. A session need not name the phase of a step */
const without = (steps: string[], known: Set<string>): string[] =>
  steps.filter((step) => !known.has(step) && (step.includes(':') || ![...known].some((each) => each.endsWith(`:${step}`))));

/**
 * Whether a state is from before the one in a save: it is older by its own clock, and lacks a
 * step that is completed there. Two machines can have different clocks, and a session can run a
 * completed step again, so neither of the two says it alone.
 */
function isStateBehind(here: unknown, saved: unknown): boolean {
  const time = (state: unknown): number => Date.parse(isObject(state) ? String(state.updated_at) : '');
  if (!(time(here) < time(saved))) return false;
  const ours = completedSteps(here);
  return [...completedSteps(saved)].some((step) => !ours.has(step));
}

/** What is to become of the record here. The one place that decides it */
export function compareRecords(here: ComparedRecord, saved: ComparedRecord): RecordStanding {
  const log = compareLogs(here.log, saved.log);
  if (log === 'differs') return 'logs_differ';
  if (log === 'behind') return 'log_behind';
  return isStateBehind(here.state, saved.state) ? 'state_behind' : 'goes_on';
}

/** The events that end a step, in the lines of a log that another one does not have */
function endedOnlyHere(here: string, other = ''): Array<Record<string, unknown>> {
  const known = new Set(plainText(other).split('\n'));
  return plainText(here).split('\n').filter((line) => !known.has(line)).map(parseJson).filter(isObject)
    .filter(({ type }) => type === 'step_complete');
}
const completedIn = (events: Array<Record<string, unknown>>): string[] =>
  events.filter(({ status }) => status === 'completed').map(({ phase, step }) => `${String(phase)}:${String(step)}`);
const isComplete = (state: unknown): boolean => isObject(state) && state.status === 'completed';

/**
 * Whether a step ended here that the save does not know: in a line of the log that the saved one
 * lacks, or in an event of a session. One that cannot be read can be of any step
 */
export function hasEndedSteps(here: ComparedRecord, saved: ComparedRecord): boolean {
  if (endedOnlyHere(here.log, saved.log).length > 0) return true;
  return here.session !== undefined && !isComplete(saved.state)
    && (!here.session.isWhole || without(here.session.completed, settledSteps(saved.state)).length > 0);
}

/**
 * The steps that the record here has as completed, by its state, its log or the events of a
 * session, and that are neither completed nor skipped in the save. They run again when the run
 * goes on from that save and gets to them. None do when it is complete.
 */
export function stepsRunAgain(here: ComparedRecord, saved: ComparedRecord): string[] {
  if (isComplete(saved.state)) return [];
  const all = [...completedSteps(here.state), ...completedIn(endedOnlyHere(here.log, saved.log)), ...here.session?.completed ?? []];
  return without([...new Set(all)], settledSteps(saved.state));
}

/** The steps that a log has as completed and the state beside it has not. The state decides, so they run again */
export const stepsOnlyInLog = (log: string, state: unknown): string[] => without([...new Set(completedIn(endedOnlyHere(log)))], settledSteps(state));

/** The value in a JSON text, or undefined when it is none */
export function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '') as unknown;
  } catch {
    return undefined;
  }
}
