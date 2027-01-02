/**
 * @fractary/faber - Run Events
 *
 * The event log of a plan-scoped run: one line for every transition, written by
 * the runner's code. It is committed with the run's state file:
 *
 *   .fractary/faber/runs/{plan_id}/state-{run_suffix}.json
 *   .fractary/faber/runs/{plan_id}/{run_suffix}/events.jsonl
 *
 * A line is the Event Gateway's event (`FaberEvent` in mcp/server/src/types.ts)
 * with `source: "runner"`. Git history is permanent, so a line holds no content:
 * statuses, numbers, and codes and sentences from the lists below. What a model, a
 * command or a person wrote during a run has no place in a line, also when the
 * state file may keep it.
 *
 * The only other text is names: of a phase, a step, an on_failure handler and the
 * workflow. They are the workflow's own, as the state file has them. The facts of a
 * run and its steps name more, such as a model, a plugin or who approved: each is a
 * token of a fixed form (run-facts.ts). A step's ID
 * is written as it is, because a reader finds the step in the state file by it. A
 * new run is refused when one is not in the form of STEP_ID_PATTERN (paths.ts), but
 * a run from before that check is resumed with the IDs it has.
 */

import * as fs from 'fs';
import * as path from 'path';
import { openPlain, plainFolder, statusOf } from './run-detail.js';
import type { RunFactField, RunFacts, RunStepFacts, RunStepLoaded } from './run-facts.js';
import type { RunDetailArchiveStop, RunStatus, RunTokens, RunWriter } from './run-state.js';
import type { FaberPhase } from '../types.js';

/** `source` of every line the runner writes. Only such lines count as facts */
const RUNNER_SOURCE = 'runner';

/** The phases an event can name: those the executor runs */
const PHASES: Record<FaberPhase, true> = { frame: true, architect: true, build: true, evaluate: true, release: true };

/** The highest event ID to count on from. A higher one is not the runner's: no run has that many events */
const HIGHEST_ID = 1e12;

/** The types of event the runner writes: a part of the Event Gateway's list */
export type RunEventType =
  | 'workflow_start'
  | 'workflow_resumed'
  | 'workflow_complete'
  | 'workflow_error'
  | 'phase_start'
  | 'phase_complete'
  | 'phase_error'
  | 'phase_skip'
  | 'step_start'
  | 'step_complete'
  | 'step_error'
  | 'step_retry'
  | 'approval_request'
  | 'approval_granted'
  | 'checkpoint'
  | 'warning';

/**
 * How a step attempt's result was decided: by a command's exit code, by the
 * status in the step's response block, by the lack of a block, by a block whose
 * status is not one FABER knows, or by an executor that failed
 */
export type RunStepDecidedBy = 'exit_code' | 'response_block' | 'no_block' | 'invalid_block' | 'executor_error';

/** Why a step runs again: `on_failure` is `retry`, or its handler asked for it */
export type RunRetryReason = 'on_failure_retry' | 'handler_asked_retry';

/** Why a step needs approval, named after the workflow setting that asks for it */
export type RunApprovalReason = 'require_approval_for' | 'phase_require_approval' | 'pause_before_release';

/** Why detail of a run is not in the storage that the project names */
export type RunArchiveReason =
  /** The project's config is there and cannot be read, so it may name a storage */
  | 'config_not_readable'
  /** The name is not in the form that the record allows */
  | 'source_name_form'
  /** The config has no storage of that name */
  | 'source_not_found'
  /** Its settings make no storage that can hold detail */
  | 'source_not_usable'
  /** It is a folder in a git work tree, and git does not confirm that it is ignored */
  | 'local_source_not_ignored'
  /** It is a folder in the detail it would hold */
  | 'local_source_in_detail'
  /** A file of the detail could not be read */
  | 'read_failed'
  /** Storage did not take a file */
  | 'write_failed'
  /** The time for a stop's archive was over */
  | 'timeout';

/** Why a save of the run was not written to its ref */
export type RunSaveReason =
  /** The run is in no git repository, or git cannot be run there */
  | 'no_repository'
  /** The run's ID, from before plan IDs were checked, can name no ref */
  | 'run_id_form'
  /** The plan, the state or the log is not a plain file, is too large, or cannot be read or written */
  | 'summary_not_readable'
  /** The run's ref stands for another ref, or names no commit */
  | 'ref_not_usable'
  /** Git did not write the save */
  | 'git_failed';

/** Why a save of the run is not on the code host */
export type RunPushReason =
  /** The repository has no remote to push to */
  | 'no_remote'
  /** The code host answered and does not have it: it did not take it, or a hook of the project stopped the push */
  | 'push_refused'
  /** The code host did not answer: no connection, or no sign-in */
  | 'push_failed'
  /** The time for a push was over */
  | 'push_timeout';

/** What a warning is about */
export type RunWarningCode =
  /** Step output is not saved: git did not confirm that its folder is ignored */
  | 'detail_not_ignored'
  /** Step output is not saved: its folder could not be written */
  | 'detail_not_written'
  /** An agent step's transcript lacks its end: a line could not be added to it */
  | 'transcript_not_written'
  /** Detail is not in the storage that the project names. `reason` says why */
  | 'detail_not_archived'
  /** Steps run with `bypassPermissions`. `steps` counts them */
  | 'permissions_bypassed'
  /** Lines before this one can be missing: the event log could not be written for a time */
  | 'events_not_written'
  /** A fact was left out, because its value is not in the form the record allows. `field` names it */
  | 'fact_not_written'
  /** The run's ref does not have the last save. `reason` says why */
  | 'save_not_written'
  /** The last save is only on this machine, although the setting asks for a push. `reason` says why */
  | 'save_not_pushed'
  /** The setting for saves could not be read, so the saves stay on this machine */
  | 'save_setting_not_read';

/** Why a step, a phase or a run failed */
export type RunErrorCode =
  | 'exit_code'
  | 'reported_failure'
  | 'pending_input'
  | 'no_response_block'
  | 'invalid_response_block'
  | 'executor_error'
  | 'step_failed'
  | 'steps_failed'
  | 'budget_spent'
  | 'unknown_permission_mode'
  /** Another runner saved the run since this one started */
  | 'other_runner'
  /** The setting asks that the last save is on the code host before a step starts, and it is not */
  | 'save_required'
  | 'run_failed';

/** The sentence for each error code. `n` is the number the sentence is about, if it has one */
const ERROR_SENTENCES: Record<RunErrorCode, (n?: number) => string> = {
  exit_code: (n?: number) => (n === undefined ? 'The command failed' : `The command exited with code ${n}`),
  reported_failure: () => 'The step reported a failure in its response block',
  pending_input: () => 'The step waits for input, which a CLI run cannot provide',
  no_response_block: () => 'The validator step returned no response block',
  invalid_response_block: () => 'The validator step returned a response block with an invalid status',
  executor_error: () => "The step's executor failed",
  step_failed: () => 'A step failed',
  steps_failed: (n?: number) => `${n ?? 'Some'} step(s) failed`,
  budget_spent: () => "The run's budget is spent",
  unknown_permission_mode: () => 'A step has an unknown permission mode',
  other_runner: () => 'Another runner continued the run',
  save_required: () => 'The last save of the run is not on the code host',
  run_failed: () => 'The run failed',
};

/** An event's error: a code, and the fixed sentence for it */
export interface RunEventError {
  code: RunErrorCode;
  message: string;
}

/** Facts of an event. Costs and tokens have the state file's names, and are absent when none was reported */
export interface RunEventMetadata extends RunFacts, Partial<RunStepFacts> {
  /** Version of the run's state file, 0 when it names none */
  record_version?: number;
  /** What writes these lines, which can be another version than the one that created the record */
  writer?: RunWriter;
  /** Null when the run names no workflow, or its name is not shaped like an ID */
  workflow_id?: string | null;
  /** Version of the SDK that runs the steps */
  sdk_version?: string | null;
  /** The step's attempt, counted across resumes as in the state file. For `step_retry`, the one that will run */
  attempt?: number;
  result?: 'success' | 'warning' | 'failure';
  decided_by?: RunStepDecidedBy;
  /** What the step's harness reported that it loaded. Absent when it reported nothing */
  loaded?: RunStepLoaded;
  exit_code?: number;
  cost_usd?: number;
  tokens_used?: RunTokens;
  /** Why the step runs again, why detail is not archived, or why a save is not written or not pushed */
  reason?: RunRetryReason | RunArchiveReason | RunSaveReason | RunPushReason;
  /** The on_failure handler that ran: its command without arguments, or `unknown` when that is no plain name */
  handler?: string;
  handler_cost_usd?: number;
  handler_tokens_used?: RunTokens;
  /** Every reason the step needs approval */
  reasons?: RunApprovalReason[];
  run_status?: RunStatus;
  /** Number of steps completed in the run */
  steps_completed?: number;
  /** Number of step failures that on_failure handled */
  failure_recoveries?: number;
  /** What a warning is about */
  code?: RunWarningCode;
  /** Number of steps a warning is about */
  steps?: number;
  /** The field that `fact_not_written` is about */
  field?: RunFactField;
  /** What a stop sent to storage. On the last line of every stop, a `checkpoint`, and on no other */
  detail_archive?: RunDetailArchiveStop;
}

/** One line of a run's events.jsonl, as the runner writes it */
export interface RunEvent {
  /** Counts from 1 within the run, and goes on when the run is resumed */
  event_id: number;
  type: RunEventType;
  timestamp: string;
  run_id: string;
  phase?: string;
  step?: string;
  status?: 'started' | 'completed' | 'failed' | 'skipped' | 'pending';
  /** Who approved a step, on `approval_granted` only. A label, not proof */
  user?: string;
  source: typeof RUNNER_SOURCE;
  duration_ms?: number;
  metadata?: RunEventMetadata;
  error?: RunEventError;
}

/** An event without what the log adds to it */
export type RunEventInput = Omit<RunEvent, 'event_id' | 'timestamp' | 'run_id' | 'source'>;

/** The error for a code, with the number its sentence is about */
export function runEventError(code: RunErrorCode, n?: number): RunEventError {
  return { code, message: ERROR_SENTENCES[code](n) };
}

/** The command of an on_failure handler, without its arguments: those, and a path, are text from outside */
export function handlerId(handler: string): string {
  const command = handler.trim().split(/\s/)[0];
  return /^\/[\w:.-]{1,100}$/.test(command) ? command : 'unknown';
}

/** The phases that the executor runs, in its order */
export const RUN_PHASES: readonly string[] = Object.keys(PHASES);

/** Whether an event can name the phase. A plan can hold others, which the executor never runs */
export function isEventPhase(phase: string): boolean {
  return Object.prototype.hasOwnProperty.call(PHASES, phase);
}

/** What workflowIdForEvent asks for, in words for an error message */
export const WORKFLOW_ID_FORM =
  'A workflow ID starts with a lower-case letter and holds only lower-case letters, digits and hyphens, ' +
  'such as widgets-default or plugin@marketplace:widgets-default, and at most 200 characters';

/**
 * A workflow's ID for an event, or null when it is not in the form that
 * workflow.schema.json asks for, alone or as `plugin@marketplace:workflow`.
 * A new run is refused when its workflow's ID is not in this form. A run from
 * before that check can hold any text there.
 */
export function workflowIdForEvent(id: string | null | undefined): string | null {
  const isId = typeof id === 'string' && id.length <= 200
    && /^([a-z][a-z0-9-]*@[a-z][a-z0-9-]*:)?[a-z][a-z0-9-]*$/.test(id);
  return isId ? id : null;
}

/**
 * Appends events to one run's events.jsonl. Nothing here throws: a run goes on
 * without its log. After events were lost, the next line that can be written is
 * a warning, `events_not_written`. Events lost after the last line of a log
 * leave no trace in it.
 *
 * The steps of a run can change the folder while it goes on. A log that is not a
 * plain file, such as a named pipe or a link, counts as one that cannot be written,
 * and so does one in a run's folder that is a link. It is not waited on, and what is
 * there stays.
 */
export class RunEventLog {
  /** Called once, the first time an event could not be written. What it throws is ignored */
  onWriteFailure?: (error: unknown) => void;
  private failureReported = false;
  /** Whether events were lost since the last line that was written */
  private eventsLost = false;
  /** ID of the next event. Unknown until the log is read, and after a failed write */
  private nextId?: number;
  /** The log as it was after the last write. A step can remove the folder it is in, with the worktree */
  private text?: string;

  constructor(
    private readonly file: string,
    private readonly runId: string
  ) {}

  /** Write one event in one append, with the warning about lost events before it if there were any */
  append(event: RunEventInput, timestamp: string): void {
    try {
      const folder = path.dirname(this.file);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(plainFolder(folder), path.basename(this.file));
      const exists = statusOf(file) !== undefined;
      const { O_RDWR, O_APPEND, O_CREAT, O_EXCL } = fs.constants;
      const fd = openPlain(file, O_RDWR | O_APPEND | (exists ? 0 : O_CREAT | O_EXCL));
      try {
        this.write(fd, exists, event, timestamp);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      this.eventsLost = true;
      this.reportFailure(error);
    }
  }

  /** @param exists - Whether the log was there before it was opened */
  private write(fd: number, exists: boolean, event: RunEventInput, timestamp: string): void {
    if (this.nextId === undefined || this.text === undefined) {
      if (exists) this.text = fs.readFileSync(fd, 'utf-8');
      this.text ??= '';
    }
    const id = this.nextId ?? highestEventId(this.text) + 1;
    this.nextId = undefined;
    const events: RunEventInput[] = this.eventsLost
      ? [{ type: 'warning', metadata: { code: 'events_not_written' } }, event]
      : [event];
    const lines = events.map((each, i) => `${this.line(each, id + i, timestamp)}\n`).join('');
    // A line that was cut off stays as it is, and is never joined with this one. A log that
    // was removed while the run goes on is written again as a whole
    const isCutOff = exists ? endsInsideLine(fd) : this.text !== '' && !this.text.endsWith('\n');
    const added = `${isCutOff ? '\n' : ''}${lines}`;
    fs.writeFileSync(fd, exists ? added : this.text + added, 'utf-8');
    this.text += added;
    this.nextId = id + events.length;
    this.eventsLost = false;
  }

  private line(event: RunEventInput, id: number, timestamp: string): string {
    const { type, phase, step, status, user, duration_ms, metadata, error } = event;
    // Fields that are undefined are left out of the line
    const line: RunEvent = {
      event_id: id, type, timestamp, run_id: this.runId, phase, step, status, user, source: RUNNER_SOURCE, duration_ms, metadata, error,
    };
    return JSON.stringify(line);
  }

  private reportFailure(error: unknown): void {
    if (this.failureReported || !this.onWriteFailure) return;
    this.failureReported = true;
    try {
      this.onWriteFailure(error);
    } catch {
      // The run does not stop for its log, nor for what its caller does about it
    }
  }
}

/**
 * The highest event ID in a log, whoever wrote its line. Lines that cannot be
 * read are passed over, and so is an ID above HIGHEST_ID: near the largest whole
 * number that JavaScript counts to, every later line would get the same ID. The
 * IDs then go on from the highest one below it, so they are not in order there.
 */
export function highestEventId(log: string): number {
  let highest = 0;
  for (const line of log.split('\n')) {
    try {
      const id = (JSON.parse(line) as { event_id?: unknown } | null)?.event_id;
      if (typeof id === 'number' && Number.isInteger(id) && id <= HIGHEST_ID && id > highest) highest = id;
    } catch {
      // Not JSON, such as a line that was cut off
    }
  }
  return highest;
}

/** Whether the last line of an open file has no newline at its end */
function endsInsideLine(fd: number): boolean {
  const { size } = fs.fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  fs.readSync(fd, last, 0, 1, size - 1);
  return last.toString('latin1') !== '\n';
}
