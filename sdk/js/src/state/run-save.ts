/**
 * @fractary/faber - Run Save
 *
 * Save points of a plan-scoped run: the runner writes the run's summary to a git
 * ref of the run's own, at the end of every step attempt and at every stop, so
 * that it outlasts the working tree, and the machine when it is pushed:
 *
 *   refs/faber/runs/{run_id}          one commit for each save, on top of the one before
 *     plan.json
 *     state-{run_suffix}.json
 *     {run_suffix}/events.jsonl
 *
 * A save is written through git objects: no branch, no index and no working tree
 * is touched. Its parents are the save before it and the head commit of the work,
 * so a fetch of the ref brings both. It names no person and no host.
 *
 * Nothing here throws. What goes wrong is a warning with a code and a reason, and
 * nothing that git printed reaches the record. One runner works on a run at a time:
 * `claim` refuses to start on a run that another runner has, before the record is
 * changed. When another runner saves the run later, this one is refused and saves no
 * more: the executor stops the run.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { RunSaveMode } from '../defaults.js';
import { getPlanPath } from '../paths.js';
import { RunAlive } from './run-alive.js';
import { statusOf } from './run-detail.js';
import { highestEventId } from './run-events.js';
import type { RunPushReason, RunSaveReason, RunWarningCode } from './run-events.js';
import { git } from './run-git.js';
import {
  ASK_TIMEOUT_MS, NotSaved, PUSH_TIMEOUT_MS, RUN_REF_PREFIX, RUN_SAVE_REMOTE, RunRef, readEventLog, readSessionSteps, readSummaryFile,
  saverEnvironment,
} from './run-ref.js';
import { compareRecords, parseJson, stepsRunAgain } from './run-progress.js';
import type { ComparedRecord, RecordStanding } from './run-progress.js';
import type { RunSaveErrorCode, RunStateStore, RunWork } from './run-state.js';

/** Most that git may print about the paths that changed */
const MAX_STATUS_BYTES = 16 * 1024 * 1024;

/** What a warning says for a person. It quotes nothing that git printed */
const SENTENCES: Record<RunSaveReason | RunPushReason, string> = {
  no_repository: 'the run is in no git repository, or git cannot be run there',
  run_id_form: 'the ID of its plan is not in FABER\'s form, so it can name no ref',
  summary_not_readable: 'its plan, state or event log is not a plain file, is larger than 16 MiB, or cannot be read or written',
  ref_not_usable: 'its ref does not name a commit, or stands for another ref',
  git_failed: 'git did not write it',
  no_remote: `the repository has no remote ${RUN_SAVE_REMOTE}`,
  push_refused: 'the code host, or a pre-push hook of the project, did not take it',
  push_failed: 'the code host cannot be reached, or the sign-in failed',
  push_timeout: 'the push took too long',
};

export interface RunSaverOptions {
  mode: RunSaveMode;
  /** Directory the run's steps work in. Its repository gets the ref */
  workingDirectory: string;
  /** The plan's file, for the commands that an error names (default: plan.json beside the run's state file) */
  planPath?: string;
  /** Longest that one push may take, with the question after one that failed, in milliseconds (default 120000) */
  pushTimeoutMs?: number;
}

/** Why a run does not start here */
export type RunNotStartedReason =
  /** A runner that is alive on this machine works on it */
  | 'runner_alive'
  /** The record was changed after it was loaded */
  | 'record_changed'
  /** This copy of the record was refused before: another runner continued the run */
  | 'copy_refused'
  /** The record here is older than the run's newest save here */
  | 'copy_behind'
  /** The record here and the run's newest save here went on in different ways */
  | 'copy_differs'
  /** The code host has a save of the run that this repository's save does not continue */
  | 'remote_ahead'
  /** Neither the record nor a save of the run is here (run-restore.ts, as those below) */
  | 'no_record'
  /** The run's ref here names no save that its record can be restored from */
  | 'save_not_usable'
  /** The plan here is another one than the plan of the save */
  | 'plan_differs'
  /** The checkout here does not contain the commit that the work of the save stands on */
  | 'work_not_here'
  /** The files of the record could not be written, or what they would replace could not be kept */
  | 'not_written'
  /** The state file here holds no state */
  | 'record_not_readable'
  /** Another worktree of the repository has the run's record, or git did not say */
  | 'record_elsewhere'
  /** The record here is complete and the last save is not, and the one does not go on from the other */
  | 'record_complete';

/** The run has a runner, or a newer record than this one, so it was not started. No step ran, and its record is as it was */
export class RunNotStartedError extends Error {
  constructor(runId: string, readonly reason: RunNotStartedReason, why: string) {
    super(`Run ${runId} was not started${['no_record', 'record_elsewhere'].includes(reason) ? '' : ', and its record here is unchanged'}: ${why}`);
    this.name = 'RunNotStartedError';
  }
}

/** A word as a shell takes it */
export const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** A command inside a sentence. One that has a backtick itself, as in the name of a folder, gets none around it: they would end at that one */
const quoted = (command: string): string => (command.includes('`') ? command : `\`${command}\``);

/** Where a command is to be typed, when that is not where this process is */
function typedIn(repository: string): string {
  try {
    const [here, there] = [process.cwd(), repository].map((dir) => fs.realpathSync(dir));
    if (here === there || here.startsWith(there + path.sep)) return '';
  } catch {
    // A step can have removed the folder that this process is in
  }
  return ` in the folder ${repository}`;
}

/**
 * What a person types to get the saves of a run from the code host. It never replaces one that is here.
 * @param repository - A folder in the repository that is to get them: a plan's path can lead to another one
 */
export const fetchCommand = (runId: string, repository: string): string => `${quoted(`fractary-faber runs fetch ${runId}`)}${typedIn(repository)}`;

/** Whether two paths name one file, which need not be there. A folder above it can be a link */
function isSameFile(one: string, other: string): boolean {
  const real = (file: string): string => {
    try {
      return fs.realpathSync(file);
    } catch {
      try {
        return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
      } catch {
        return path.resolve(file);
      }
    }
  };
  return real(one) === real(other);
}

/**
 * What a person types, in the folder this process is in, to go on with a run: with the path
 * of its plan when the run's ID alone would not lead there.
 */
export function resumeCommand(runId: string, planPath: string): string {
  let isFound = false;
  try {
    isFound = isSameFile(getPlanPath(runId), planPath);
  } catch {
    // A step can have removed the folder that this process is in
  }
  return `fractary-faber workflow-execute ${isFound ? '' : `${shellWord(planPath)} `}--resume ${runId}`;
}

/** What a person types to put the last save of a run in the place of its record here */
export const restoreCommand = (runId: string, planPath: string): string => quoted(`${resumeCommand(runId, planPath)} --restore`);
/** How a person gets a run's ref out of the way. A ref that is broken can need the second way */
export const deleteRefHint = (ref: string, repository: string): string => `\`git update-ref --no-deref -d ${ref}\`${typedIn(repository)} or as a file in the git folder`;

/** What `--restore` costs: the steps that only the record here has as completed */
const runAgain = (steps: string[]): string => (steps.length === 0 ? ''
  : `. The record here has ${steps.join(', ')} as completed and that save does not, so after --restore ${steps.length === 1 ? 'this step runs again when the run gets to it' : 'these steps run again when the run gets to them'}`);

/**
 * The error for a copy of a record that a runner stopped on because another one continued the run
 * @param again - The steps that run again when the last save is put in its place
 */
export function copyRefused(runId: string, planPath: string, again: string[]): RunNotStartedError {
  return new RunNotStartedError(runId, 'copy_refused', 'a runner stopped on this copy of the record because another one continued the run. Resume it where it ran last, '
    + `or go on from the last save of its ref here with ${restoreCommand(runId, planPath)}${runAgain(again)}`);
}

/** The error for a record that changed between the first look at it and now */
export function recordChanged(runId: string): RunNotStartedError {
  return new RunNotStartedError(runId, 'record_changed', 'the record was changed while this command started. Look at the run, and resume it if it is not complete');
}

/**
 * The error for something else than a plain file in the place of the state file here. A link
 * would be followed when the state is read, and replaced when it is written.
 */
export function stateNotPlain(runId: string, statePath: string): RunNotStartedError | undefined {
  const status = statusOf(statePath);
  if (!status || status.isFile()) return undefined;
  const [is, it] = status.isSymbolicLink() ? ['a link and not a plain file', 'the link'] : ['no plain file', 'what is there'];
  return new RunNotStartedError(runId, 'record_not_readable', `its state file here, ${statePath}, is ${is}. Put a plain file in its place, `
    + `or remove ${it}: the record is then restored from the run's last save as one that is not here`);
}

/** The error for a state file here that holds no state */
export function recordNotReadable(runId: string, statePath: string, planPath: string, again: string[]): RunNotStartedError {
  return new RunNotStartedError(runId, 'record_not_readable', `its state file here, ${statePath}, holds no state: it is empty or damaged. `
    + `Put the last save of the run in its place with ${restoreCommand(runId, planPath)}${runAgain(again)}`);
}

/** The error for a run that a runner on this machine works on */
export function otherRunnerAlive(runId: string, pid: number, aliveFile: string | undefined): RunNotStartedError {
  return new RunNotStartedError(runId, 'runner_alive',
    `another runner on this machine works on it, process ${pid}. If that process is no runner, delete ${aliveFile}`);
}

/**
 * The error for a record here that does not go on from the last save here
 * @param standing - How it stands to that save. With `state_gone`, only its log is here
 * @param again - The steps that run again when that save is put in its place
 */
export function unlikeLastSave(
  runId: string, standing: Exclude<RecordStanding, 'goes_on'> | 'state_gone', planPath: string, again: string[]
): RunNotStartedError {
  const ref = `${RUN_REF_PREFIX}${runId}`;
  const why = {
    logs_differ: `its event log here and the one in its last save, ${ref}, went on in different ways`,
    log_behind: `it is older than the last save of the run, ${ref}: its event log lacks lines that this save has`,
    state_behind: `it is older than the last save of the run, ${ref}: its state lacks steps that this save has as completed`,
    state_gone: `its state is not here, and its event log or its events folder here has steps that ended and that are not in the last save of the run, ${ref}, or an event that cannot be read`,
  }[standing];
  return new RunNotStartedError(runId, standing === 'logs_differ' ? 'copy_differs' : 'copy_behind',
    `${why}. Resume it where it ran last, or put that save in the place of the record here with ${restoreCommand(runId, planPath)}, `
    + `which keeps what it replaces${runAgain(again)}`);
}

/**
 * The error for a run that the remote has a save of which is not here.
 * @param here - What the run's ref here is: saves that the remote's is not among, one that is broken, or none
 * @param repository - A folder in the repository that is meant by here
 */
export function remoteAhead(runId: string, here: 'not_among' | 'broken' | 'none', repository: string): RunNotStartedError {
  const ref = `${RUN_REF_PREFIX}${runId}`;
  const fetch = fetchCommand(runId, repository);
  const why = {
    not_among: `that is not among the saves here. Resume it where it ran last, or get that save with ${fetch}, and resume the run`,
    broken: `, and the ref here, ${ref}, cannot be used. Delete it, with ${deleteRefHint(ref, repository)}, get the save with ${fetch}, and resume the run`,
    none: `, and there is none here. Get it with ${fetch}, and resume the run`,
  }[here];
  return new RunNotStartedError(runId, 'remote_ahead', `the remote ${RUN_SAVE_REMOTE} has a save of it${here === 'not_among' ? ' ' : ''}${why}`);
}

/** Without a code it is about another runner, which the run's own error says too */
type OnWarning = (message: string, code?: RunWarningCode, reason?: RunSaveReason | RunPushReason) => void;

/** One entry of a git tree, as `git mktree -z` reads it */
function treeEntry(kind: 'blob' | 'tree', id: string, name: string): string {
  return `${kind === 'blob' ? '100644' : '040000'} ${kind} ${id}\t${name}\0`;
}

/**
 * Writes and pushes the saves of one run, and keeps its liveness file while the
 * runner works. `claim` the run before its record is changed: the run's ref may
 * then move only from the save it names at that moment.
 */
export class RunSaver {
  private readonly repo: RunRef;
  private alive?: RunAlive;
  /** The last save, as it was read at the start or written since. Null when there is none */
  private tip: string | null = null;
  private tipRead = false;
  /** Head commit of the work when it was last seen */
  private head: string | null = null;
  /** The plan, as it was last saved */
  private plan?: Buffer;
  private written = false;
  private onHost = false;
  /** Why the remote could not be asked at the start */
  private notAsked?: RunPushReason;
  private isRefused = false;
  /** What the last warning was about. Empty once a save succeeded */
  private warnedOf = '';
  private warningCallback?: OnWarning;

  constructor(
    private readonly runState: RunStateStore,
    private readonly options: RunSaverOptions
  ) {
    this.repo = new RunRef(runState.runId, options.workingDirectory);
  }

  /**
   * Take the run for this runner, before its record is changed. Nothing is written but the
   * liveness file.
   * @returns Why the run may not start here, if so: it has a runner, or a newer record
   */
  async claim(): Promise<RunNotStartedError | undefined> {
    const { runId } = this.runState;
    const notPlain = stateNotPlain(runId, this.runState.statePath);
    if (notPlain) return notPlain;
    if (this.runState.state.error_code === 'other_runner') return copyRefused(runId, this.planPath, await this.stepsNotSaved());
    try {
      await this.findRepository();
    } catch {
      // The first save tries again, and warns
      return undefined;
    }
    const other = await this.holdAlive();
    if (other) {
      return otherRunnerAlive(runId, other.pid, this.repo.aliveFile);
    }
    // Another runner can have ended between the load of the record and now
    if (!this.runState.isOnDisk()) {
      return recordChanged(runId);
    }
    try {
      // Now, because the first step can remove the folder it is in
      this.plan = readSummaryFile(path.join(fs.realpathSync(path.dirname(this.runState.statePath)), 'plan.json'));
    } catch {
      // The first save tries again, and warns
    }
    let broken = false;
    try {
      await this.readTip();
      const records = await this.readRecords();
      const standing = records ? compareRecords(records.here, records.saved) : 'goes_on';
      if (records && standing !== 'goes_on') return unlikeLastSave(runId, standing, this.planPath, stepsRunAgain(records.here, records.saved));
    } catch (error) {
      // Nothing is known of the save here. The first save tries again, and warns
      this.tipRead = false;
      broken = error instanceof NotSaved && error.refIsBroken;
      if (!broken) return undefined;
    }
    if (this.options.mode === 'local') return undefined;
    const answer = await this.repo.ask(this.tip, Date.now() + Math.min(this.pushLimit, ASK_TIMEOUT_MS));
    if (typeof answer === 'object') this.notAsked = answer.reason;
    else if (answer === 'ahead') return remoteAhead(runId, broken ? 'broken' : this.tip === null ? 'none' : 'not_among', this.options.workingDirectory);
    return undefined;
  }

  /** Warn about what `claim` could not do. Call it once the run has begun, so that the warning is in its log */
  reportClaim(): void {
    if (this.notAsked) this.warn('save_not_pushed', this.notAsked);
  }

  /**
   * Set what is called when a save is not written or not pushed: once, until a save succeeds
   * or the reason is another one. What it throws is ignored
   */
  onWarning(callback: OnWarning): void {
    this.warningCallback = callback;
  }

  /** Whether another runner saved the run since this one started. No save is written any more */
  get refused(): boolean {
    return this.isRefused;
  }

  /** Save the run as it is on disk now, and push it when the setting asks for that */
  async save(): Promise<void> {
    if (this.isRefused) return;
    this.written = false;
    this.onHost = false;
    this.repo.timedOut = false;
    this.alive?.refresh();
    try {
      await this.write();
    } catch (error) {
      if (!this.isRefused) this.warn('save_not_written', error instanceof NotSaved ? error.reason : 'git_failed');
      return;
    }
    this.written = true;
    if (this.options.mode === 'local') this.warnedOf = '';
    else await this.push();
  }

  /**
   * Whether a step may start. With `required`, a save that is not on the code host is
   * tried once more, unless the code host did not answer in time.
   * @returns Why it may not, if so
   */
  async whyNotStart(): Promise<RunSaveErrorCode | undefined> {
    if (!this.isRefused && this.options.mode === 'required' && !this.onHost) {
      if (!this.repo.timedOut) await (this.written ? this.push() : this.save());
      if (!this.onHost && !this.refused) return 'save_required';
    }
    return this.isRefused ? 'other_runner' : undefined;
  }

  /** The runner stops, or its run ended in an error: it is not alive any more */
  end(): void {
    this.alive?.end();
  }

  // ── The ref ────────────────────────────────────────────────────────

  private get planPath(): string {
    return this.options.planPath ?? path.join(path.dirname(this.runState.statePath), 'plan.json');
  }

  private get ref(): string {
    return this.repo.name;
  }

  /** Find the repository that the steps work in. @throws NotSaved */
  private async findRepository(): Promise<void> {
    if (this.repo.isFound) return;
    await this.repo.find();
    // The first step can remove the worktree
    this.head = await this.repo.head();
  }

  /** Say that this runner works on the run. @returns The runner on this machine that does so already */
  private async holdAlive(): Promise<{ pid: number } | undefined> {
    if (this.repo.aliveFile) this.alive ??= new RunAlive(this.repo.aliveFile);
    return this.alive?.hold();
  }

  /** Read the save that the run's ref names, from which alone this runner moves it. @throws NotSaved */
  private async readTip(): Promise<void> {
    this.tip = null;
    this.tip = await this.repo.read();
    this.tipRead = true;
  }

  /** The steps that only the record here has as completed. None when nothing is known of a save */
  private async stepsNotSaved(): Promise<string[]> {
    try {
      await this.findRepository();
      await this.readTip();
      const records = await this.readRecords();
      return records ? stepsRunAgain(records.here, records.saved) : [];
    } catch {
      return [];
    }
  }

  /** The record here and the one in the last save, or undefined when there is no save. @throws NotSaved when one of them cannot be read */
  private async readRecords(): Promise<{ here: ComparedRecord; saved: ComparedRecord } | undefined> {
    if (this.tip === null) return undefined;
    const { statePath, eventsPath } = this.runState;
    const planDir = path.dirname(statePath);
    const open = await this.repo.open(this.tip);
    const saved = async (file: string): Promise<string | undefined> =>
      (await open(path.relative(planDir, file).split(path.sep).join('/')))?.toString('utf-8');
    let here: string;
    try {
      here = readEventLog(eventsPath);
    } catch {
      throw new NotSaved('summary_not_readable');
    }
    return {
      here: { state: this.runState.state, log: here, session: readSessionSteps(path.dirname(eventsPath)) },
      saved: { state: parseJson(await saved(statePath)), log: await saved(eventsPath) ?? '' },
    };
  }

  /** Write one save, and move the ref to it. @throws NotSaved */
  private async write(): Promise<void> {
    await this.findRepository();
    if (!this.alive?.isHeld) await this.holdAlive();
    if (!this.tipRead) {
      // It could not be read when the run started. Whose the save there is cannot be told any
      // more, so it stays as it is, and this run does not count as one that another runner has
      await this.readTip();
      const records = await this.readRecords();
      if (records && compareRecords(records.here, records.saved) !== 'goes_on') {
        this.tipRead = false;
        throw new NotSaved('ref_not_usable');
      }
    }
    const stays = await this.repo.worktreeStays();
    if (stays) this.head = await this.repo.head();
    const { head } = this;
    const { files, updatedAt: time } = this.summary({ commit: head, unsaved: stays ? await this.countUnsaved() : null });

    const blob = (content: Buffer): Promise<string> => this.repo.need(['hash-object', '-w', '--stdin'], { input: content });
    const tree = (entries: string[]): Promise<string> => this.repo.need(['mktree', '-z'], { input: entries.join('') });
    const entries = [treeEntry('blob', await blob(files.state.content), files.state.name)];
    if (files.plan) entries.push(treeEntry('blob', await blob(files.plan), 'plan.json'));
    if (files.events) entries.push(treeEntry('tree', await tree([treeEntry('blob', await blob(files.events), 'events.jsonl')]), files.suffix));

    const date = `@${Math.max(0, Math.floor(time / 1000) || 0)} +0000`;
    const env = saverEnvironment(date);
    const message = `run ${this.runState.runId}, event ${highestEventId(files.events?.toString('utf-8') ?? '')}`;
    const parents = [this.tip, head].flatMap((parent) => (parent === null ? [] : ['-p', parent]));
    const commit = await this.repo.need(['commit-tree', await tree(entries), ...parents, '-m', message], { env });

    const move = async (from: string | null): Promise<boolean> =>
      (await this.repo.run(['update-ref', '--no-deref', this.ref, commit, from ?? '0'.repeat(commit.length)], { env })).code === 0;
    const isMoved = await move(this.tip);
    // A hook can keep git until the limit after the ref has moved
    const now = isMoved ? commit : await this.repo.read();
    if (now !== commit) {
      if (now !== null && now !== this.tip) {
        this.refuse();
        throw new NotSaved('git_failed');
      }
      // Someone deleted the ref. This save still has those before it as its parents
      if (now !== null || this.tip === null || !await move(null)) throw new NotSaved('git_failed');
    }
    this.tip = commit;
  }

  /** The run's summary files, with what a save says of the work in the state. @throws NotSaved */
  private summary(work: RunWork): {
    files: { suffix: string; state: { name: string; content: Buffer }; plan?: Buffer; events?: Buffer };
    updatedAt: number;
  } {
    try {
      this.runState.recordWork(work);
      const planDir = fs.realpathSync(path.dirname(this.runState.statePath));
      const suffix = path.basename(path.dirname(this.runState.eventsPath));
      const name = path.basename(this.runState.statePath);
      const content = readSummaryFile(path.join(planDir, name));
      if (!content) throw new Error('There is no state file');
      // A step can remove the folder. The store writes the state and the log there again, and nobody the plan
      this.plan = readSummaryFile(path.join(planDir, 'plan.json')) ?? this.plan;
      return {
        files: {
          suffix,
          state: { name, content },
          // A caller of the SDK may keep its plan elsewhere, and a log can be missing when it could not be written
          plan: this.plan,
          events: readSummaryFile(path.join(planDir, suffix, path.basename(this.runState.eventsPath))),
        },
        updatedAt: Date.parse(this.runState.state.updated_at),
      };
    } catch {
      throw new NotSaved('summary_not_readable');
    }
  }

  /**
   * Number of paths with changes that no commit holds, in the whole working tree of the
   * work. The run's own files are not counted. Null when git does not say.
   */
  private async countUnsaved(): Promise<number | null> {
    try {
      const cwd = this.options.workingDirectory;
      const top = await git(cwd, ['rev-parse', '--show-toplevel']);
      if (!top) return null;
      const planDir = fs.realpathSync(path.dirname(this.runState.statePath));
      const own = [path.join(planDir, 'plan.json'), path.join(planDir, path.basename(this.runState.statePath)),
        path.join(planDir, path.basename(path.dirname(this.runState.eventsPath)))]
        .map((file) => path.relative(fs.realpathSync(top), file).split(path.sep).join('/'))
        .filter((file) => !path.isAbsolute(file) && file.split('/')[0] !== '..');
      const changed = await git(cwd, [
        'status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--', ':/', ...own.map((file) => `:(top,exclude,literal)${file}`),
      ], { maxBuffer: MAX_STATUS_BYTES });
      return changed === null ? null : changed.split('\0').length - 1;
    } catch {
      return null;
    }
  }

  // ── The push ───────────────────────────────────────────────────────

  /** Push the last save, and with it every one before it. Never forced: a ref that moved on is another runner's */
  private async push(): Promise<void> {
    const reason = await this.whyNotPushed();
    if (this.isRefused) return;
    this.onHost = reason === undefined;
    if (reason === undefined) this.warnedOf = '';
    else this.warn('save_not_pushed', reason);
  }

  private get pushLimit(): number {
    return this.options.pushTimeoutMs ?? PUSH_TIMEOUT_MS;
  }

  private async whyNotPushed(): Promise<RunPushReason | undefined> {
    const deadline = Date.now() + this.pushLimit;
    const place = await this.repo.place();
    // Without the remote, git would take the name for a folder
    if (await git(place.cwd, [...place.args, 'remote', 'get-url', RUN_SAVE_REMOTE]) === null) return 'no_remote';
    // Settings of the project that are for its own pushes, and that a push of one ref fails with.
    // Its pre-push hook runs as for any other, and what it prints is not read
    const pushed = await this.repo.network(place, [
      '-c', `remote.${RUN_SAVE_REMOTE}.mirror=false`, '-c', 'push.pushOption=',
      'push', '--quiet', '--no-signed', '--no-follow-tags', '--recurse-submodules=no', RUN_SAVE_REMOTE, `${this.tip ?? ''}:${this.ref}`,
    ], deadline, false);
    if (pushed.code === 0) return undefined;
    if (pushed.timedOut) return 'push_timeout';
    // Why it failed is for the code host to say, and not for a hook
    const answer = await this.repo.ask(this.tip, deadline);
    if (typeof answer === 'object') return answer.reason;
    if (answer === 'same') return undefined;
    if (answer === 'ahead') this.refuse();
    return 'push_refused';
  }

  // ── Another runner, and warnings ───────────────────────────────────

  private refuse(): void {
    this.isRefused = true;
    this.tell(`Another runner continued this run: ${this.ref} has a save that this runner did not write. This runner stops, and saves no more of the run`);
  }

  private warn(code: RunWarningCode, reason: RunSaveReason | RunPushReason): void {
    if (this.warnedOf === `${code} ${reason}`) return;
    this.warnedOf = `${code} ${reason}`;
    const what = code === 'save_not_written' ? 'A save of this run is not written' : 'A save of this run is only on this machine';
    this.tell(`${what}: ${SENTENCES[reason]}`, code, reason);
  }

  private tell(...args: Parameters<OnWarning>): void {
    try {
      this.warningCallback?.(...args);
    } catch {
      // The run does not stop for what its caller does about a warning
    }
  }
}
