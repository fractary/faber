/**
 * @fractary/faber - Run Progress
 *
 * How the record of a run in a working tree stands to the one in its last save. The event
 * logs say which of the two went on from the other. What was done is compared in the two
 * states: the attempts that ended, the steps and phases that completed, the approvals, and
 * the end of the run. No clock is read: a state says by itself when it was written, and
 * nobody else confirms it. The restore (run-restore.ts) and the start (run-save.ts) both
 * ask here, so that they never disagree.
 */

import { compareLogs } from './run-ref.js';

/** Where a state stands to another: what it lacks of what the other has done, or has more */
export type Progress = 'behind' | 'equal' | 'ahead' | 'differs';

/** What is to become of a record here, next to the last save */
export type RecordStanding =
  /** It is the one in the save, or goes on from it */
  | 'goes_on'
  /** It is older, and holds nothing that is lost when its state, its log or both are taken from the save */
  | 'state_older'
  | 'log_older'
  | 'both_older'
  /** Each of the two records has what the other lacks. Only a person can say which one counts */
  | 'logs_differ'
  | 'states_differ'
  /** Its log lacks lines of the save, and its state has what the save lacks */
  | 'log_lacks_lines';

/** A record as far as it is compared: the state as it was read, and the text of the log */
export interface ComparedRecord {
  state: unknown;
  log: string;
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const entries = (value: unknown): Array<[string, Record<string, unknown>]> =>
  Object.entries(isObject(value) ? value : {}).filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1]));

/** How often each thing was done, by a state. A state that is none has done nothing */
function done(state: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  if (!isObject(state)) return counts;
  for (const [phase, { status: phaseStatus, steps }] of entries(state.phases)) {
    if (phaseStatus === 'completed') counts.set(`phase ${phase}`, 1);
    for (const [id, { status, attempts, approved_at: approvedAt }] of entries(steps)) {
      const started = typeof attempts === 'number' && Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 0;
      const hasEnded = status === 'completed' || status === 'failed';
      counts.set(`attempts ${phase}:${id}`, status === 'in_progress' ? Math.max(0, started - 1) : Math.max(started, hasEnded ? 1 : 0));
      if (status === 'completed') counts.set(`step ${phase}:${id}`, 1);
      if (approvedAt !== undefined) counts.set(`approval ${phase}:${id}`, 1);
    }
  }
  if (state.status === 'completed') counts.set('run', 1);
  return counts;
}

/** What the state here has done, next to the one in a save */
export function compareProgress(here: unknown, saved: unknown): Progress {
  const [ours, theirs] = [done(here), done(saved)];
  const hasMore = (one: Map<string, number>, other: Map<string, number>): boolean =>
    [...one].some(([what, times]) => times > (other.get(what) ?? 0));
  const [isAhead, isBehind] = [hasMore(ours, theirs), hasMore(theirs, ours)];
  if (isAhead) return isBehind ? 'differs' : 'ahead';
  return isBehind ? 'behind' : 'equal';
}

/** What is to become of the record here. The one place that decides it */
export function compareRecords(here: ComparedRecord, saved: ComparedRecord): RecordStanding {
  const log = compareLogs(here.log, saved.log);
  if (log === 'differs') return 'logs_differ';
  const progress = compareProgress(here.state, saved.state);
  if (progress === 'differs') return 'states_differ';
  if (log === 'behind') return ({ behind: 'both_older', equal: 'log_older', ahead: 'log_lacks_lines' } as const)[progress];
  // What a runner leaves that was killed: a log with lines that no save has
  return progress === 'behind' ? 'state_older' : 'goes_on';
}

/** Whether nothing is lost when the older part of a record is taken from the save */
export const isOlder = (standing: RecordStanding): standing is 'state_older' | 'log_older' | 'both_older' =>
  standing === 'state_older' || standing === 'log_older' || standing === 'both_older';

/** The value in a JSON text, or undefined when it is none */
export function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '') as unknown;
  } catch {
    return undefined;
  }
}
