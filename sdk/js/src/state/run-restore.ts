/**
 * @fractary/faber - Run Restore
 *
 * Writes the record of a run into the working tree from the newest save on the run's ref
 * in this repository, so that the run can go on here:
 *
 *   plan.json, state-{run_suffix}.json, {run_suffix}/events.jsonl    bytes as in the save
 *
 * It does so by itself when the record or its plan is not here, and when the record here is
 * older (run-progress.ts) and two things are certain: git holds every file that is overwritten,
 * in an earlier save or in the commit that is checked out, and no step that is finished here
 * runs again. Everything else is replaced only when the caller asks for it, and only once it is
 * kept in the run's local detail. A record that goes on from the save is never replaced, nor one
 * that is complete by a save that is not. Nothing is fetched, and no branch, ref or other file is
 * touched. All that can refuse a restore is looked at before the first file is written: the save
 * itself too. `RunSaver.claim` comes after it, as for any resume.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { RunSaveMode } from '../defaults.js';
import { findProjectRoot } from '../config.js';
import { getPlanPath, getPlanRoot, parseRunId } from '../paths.js';
import { findPlanFault } from './plan-check.js';
import { RunAlive } from './run-alive.js';
import { RunDetail, statusOf } from './run-detail.js';
import { RUN_PHASES } from './run-events.js';
import { FACT_FORMS } from './run-facts.js';
import { git, runGit } from './run-git.js';
import { compareRecords, hasEndedSteps, isObject, parseJson, stepsRunAgain } from './run-progress.js';
import { ASK_TIMEOUT_MS, NotSaved, RunRef, compareLogs, isSameContent, readEventLog, readSessionSteps, readSummaryFile } from './run-ref.js';
import type { LogOnDisk, SessionSteps } from './run-ref.js';
import {
  RunNotStartedError, copyRefused, deleteRefHint, fetchCommand, otherRunnerAlive, recordChanged, recordNotReadable, remoteAhead, shellWord,
  stateNotPlain, unlikeLastSave,
} from './run-save.js';
import type { RunNotStartedReason } from './run-save.js';
import { RunStateStore } from './run-state.js';
import type { RunState, RunStatus, RunStepStatus } from './run-state.js';

export interface RunRestoreOptions {
  runId: string;
  /** The plan's folder, where the record is or will be */
  planDir: string;
  /** The plan's file, when it has another name there than `plan.json` */
  planPath?: string;
  /** Directory the run's steps will work in. Its repository has the ref, and its checkout must contain the work */
  workingDirectory: string;
  /** How the run will be saved. But for `local`, the remote is asked whether it has a newer save */
  mode: RunSaveMode;
  /** Put the whole save in the place of a record here that does not go on from it, and keep what is replaced. One that goes on from the save stays */
  replace?: boolean;
  /** Nobody named the plan's folder: nothing is written here when another worktree of the repository has the run's record */
  checkWorktrees?: boolean;
  /** Write nothing, and say what would be done. The plan of the save is in the outcome */
  dryRun?: boolean;
  /** Called with the state that the run is to go on from, and the plan in the save, before anything is written. What it throws refuses the restore */
  check?: (state: RunState, plan: SavedPlan | undefined) => void;
}

export interface RunRestoreOutcome {
  /**
   * Why the record was restored: it was not here, it was older, or its replacement was asked for.
   * With `state` and `plan`, only that one was older or not here, and only it was written.
   * Undefined when nothing was
   */
  restored?: 'missing' | 'behind' | 'state' | 'replaced' | 'plan';
  /** With `replaced`: the steps, each as `phase:step`, that only the record here had as completed. They run again. Not there when there are none */
  again?: string[];
  /** Number of changed paths that were in no commit at the save, and are in no save. 0 when git did not say */
  unsaved: number;
  /** With `replaced`, and not with `dryRun`: the folder that has what was replaced */
  kept?: string;
  /** With `dryRun`: the plan of the save */
  plan?: string;
}

/** What a plan that can be run has, as far as it is looked at here */
export interface SavedPlan {
  id?: string;
  workflow: { phases: Record<string, { enabled?: boolean; steps?: Array<{ id: string }> }> };
}

/** A file of the record: where it is, and what it is to hold */
interface RecordFile {
  /** Its name in a save, and its path from the plan's folder */
  name: string;
  content: Buffer;
}

/** The record here as it was when it was decided what becomes of it */
interface Seen {
  state?: Buffer;
  log?: Buffer;
  plan?: Buffer;
  session: SessionSteps;
}

/** What is known before anything is written */
interface Restore {
  seen: Seen;
  why: NonNullable<RunRestoreOutcome['restored']>;
  /** The one the run is to go on from */
  state: RunState;
  /** The one in the save */
  saved: RunState;
  /**
   * What is written, in this order, so that the next resume can tell a restore that was cut off.
   * A missing record gets its state last: until then it is still missing. An older one gets it
   * first: beside the new state its old log is still older, and git still holds it.
   */
  files: RecordFile[];
  /** The steps that run again, and only the record here has as completed */
  again: string[];
  plan?: Buffer;
  tip: string;
}

const STATUSES: ReadonlySet<unknown> = new Set<RunStatus>(['in_progress', 'paused', 'awaiting_approval', 'completed', 'failed']);
const STEP_STATUSES: ReadonlySet<unknown> = new Set<RunStepStatus>(['pending', 'in_progress', 'completed', 'failed', 'skipped']);

/** The object in a JSON file, or null when it holds none */
function parseObject(content: Buffer | undefined): Record<string, unknown> | null {
  const value = parseJson(content?.toString('utf-8'));
  return isObject(value) ? value : null;
}

/**
 * The state in a save, or null when it is not one of the run that a runner can go on from. A
 * step whose status is no known word, and one of a phase that is not there, would run again.
 */
function parseState(content: Buffer | undefined, runId: string, plan: SavedPlan | null): RunState | null {
  const state = parseObject(content);
  const runs = Object.entries(plan?.workflow.phases ?? {}).filter(([name, phase]) => phase.enabled && RUN_PHASES.includes(name));
  return state !== null && state.run_id === runId && state.plan_id === parseRunId(runId)?.planId && STATUSES.has(state.status)
    && Array.isArray(state.steps_completed) && isObject(state.phases)
    && Object.values(state.phases).every((phase) => isObject(phase) && isObject(phase.steps) && Object.values(phase.steps).every((step) => isObject(step) && STEP_STATUSES.has(step.status)))
    && runs.every(([name]) => Object.hasOwn(state.phases as object, name))
    ? state as unknown as RunState : null;
}

/** The plan in a save, or null when it is not the run's, or cannot be run */
function parsePlan(content: Buffer, planId: string | undefined): SavedPlan | null {
  const plan = parseObject(content);
  return plan !== null && (plan.id || planId) === planId && findPlanFault(plan.workflow) === undefined ? plan as unknown as SavedPlan : null;
}

/** Folder in the run's own where the files are made before they get their place */
const MAKING_DIR = '.restore';

/** Restores the record of one run */
class RunRestorer {
  private readonly repo: RunRef;
  private readonly suffix: string;
  private readonly stateName: string;
  private readonly logName: string;
  /** The plan's file. Written only under the name it has in a save */
  private readonly planPath: string;

  /** @throws Error if the run ID is not plan-scoped */
  constructor(private readonly options: RunRestoreOptions) {
    const { runId, planDir, workingDirectory } = options;
    this.stateName = path.basename(RunStateStore.statePathFor(planDir, runId));
    this.suffix = parseRunId(runId)?.suffix ?? '';
    this.logName = `${this.suffix}/events.jsonl`;
    this.planPath = options.planPath ?? path.join(planDir, 'plan.json');
    this.repo = new RunRef(runId, workingDirectory);
  }

  async run(): Promise<RunRestoreOutcome> {
    let first: Restore | undefined;
    let refusal: unknown;
    try {
      first = await this.decide();
      if (!first) return { unsaved: 0 };
      if (this.options.dryRun) return await this.restore(first);
    } catch (error) {
      // A record that a runner here works on is not older: that runner is the reason
      if (this.options.dryRun || !this.repo.aliveFile || !(error instanceof RunNotStartedError) || !['copy_behind', 'copy_differs'].includes(error.reason)) throw error;
      refusal = error;
    }
    // No other runner starts while the files are written. The start itself takes the run again
    const alive = new RunAlive(this.repo.aliveFile ?? '');
    try {
      const other = await alive.hold();
      if (other) throw otherRunnerAlive(this.options.runId, other.pid, alive.file);
      if (!first) throw refusal;
      // A runner can have ended between the first look and now
      const restore = await this.isAsSeen(first) ? first : await this.decide();
      return restore ? await this.restore(restore) : { unsaved: 0 };
    } finally {
      alive.end();
    }
  }

  /** The record here now */
  private look(): Seen {
    return {
      state: this.readHere(this.stateName), log: this.readHere(this.logName), plan: this.readHere(this.planPath),
      session: readSessionSteps(path.join(this.options.planDir, this.suffix)),
    };
  }

  /** Whether the record here is still the one that was looked at */
  private isUnchanged(seen: Seen): boolean {
    const now = this.look();
    const isSame = (one: Buffer | undefined, other: Buffer | undefined): boolean => (one && other ? one.equals(other) : one === other);
    return isSame(now.state, seen.state) && isSame(now.log, seen.log) && isSame(now.plan, seen.plan)
      && JSON.stringify(now.session) === JSON.stringify(seen.session);
  }

  /** The same, and the run's ref still names the same save */
  private async isAsSeen({ seen, tip }: Restore): Promise<boolean> {
    try {
      return await this.repo.read() === tip && this.isUnchanged(seen);
    } catch {
      return false;
    }
  }

  private async restore(restore: Restore): Promise<RunRestoreOutcome> {
    const { why, state, plan, again } = restore;
    this.options.check?.(state, plan && (parsePlan(plan, parseRunId(this.options.runId)?.planId) ?? undefined));
    const planFile = this.planToWrite(plan);
    if (this.options.checkWorktrees) await this.checkElsewhere();
    // With its plan alone missing, the record here goes on from where it is
    if (why !== 'plan') await this.checkWork(restore.saved);
    const unsaved = why === 'plan' ? 0 : state.work?.unsaved;
    const outcome: RunRestoreOutcome = { restored: why, unsaved: typeof unsaved === 'number' ? unsaved : 0, ...(again.length > 0 && { again }) };
    if (this.options.dryRun) return { ...outcome, plan: plan?.toString('utf-8') };
    if (this.options.mode !== 'local') {
      const answer = await this.repo.ask(restore.tip, Date.now() + ASK_TIMEOUT_MS);
      // A remote that does not say is for the start to report
      if (answer === 'ahead') throw remoteAhead(this.options.runId, 'not_among', this.options.workingDirectory);
    }
    const kept = this.write([...planFile, ...restore.files], why === 'replaced', restore.seen);
    return { ...outcome, ...(kept !== undefined && { kept }) };
  }

  /**
   * Whether the record here is to be restored, and from what.
   * @returns Undefined when it stays as it is: it goes on from the save, or nothing is known of a save
   * @throws RunNotStartedError when there is nothing to go on from, and when it is not to be
   *   restored and does not go on either. What is known here is not left to the start, which
   *   asks git again and can get no answer
   */
  private async decide(): Promise<Restore | undefined> {
    const { runId, planDir, workingDirectory, replace = false } = this.options;
    const fetch = fetchCommand(runId, workingDirectory);
    const statePath = path.join(planDir, this.stateName);
    const notPlain = stateNotPlain(runId, statePath);
    if (notPlain) throw notPlain;
    const seen = this.look();
    const stateHere = seen.state;
    const hasPlan = seen.plan !== undefined;
    /** Nothing is known of a save. With a record here, that is for the start to deal with */
    const without = (reason: RunNotStartedReason, why: string): undefined => {
      if (!replace && this.isNoState(stateHere)) throw recordNotReadable(runId, statePath, this.planPath, []);
      if (stateHere !== undefined && hasPlan && !replace) return undefined;
      throw this.refusal(reason, why);
    };
    const nothingHere = `${stateHere === undefined ? 'neither its record nor its ref is here' : !hasPlan ? `neither its plan nor its ref, ${this.repo.name}, is here` : `its ref, ${this.repo.name}, is not here`}. Get the ref with ${fetch}, and resume the run`;
    let tip: string | null;
    let saved: { state?: Buffer; log?: Buffer; plan?: Buffer };
    try {
      await this.repo.find();
      tip = await this.repo.read();
      if (tip === null) return without('no_record', nothingHere);
      const open = await this.repo.open(tip, true);
      saved = { state: await open(this.stateName), log: await open(this.logName), plan: await open('plan.json') };
    } catch (error) {
      if (!(error instanceof NotSaved)) throw error;
      if (error.reason === 'no_repository') return without('no_record', 'this is no git repository, or git cannot be run here, so there is no ref to take its record from');
      if (error.reason === 'run_id_form') return without('no_record', 'the ID of its plan is not in FABER\'s form, so there is no ref to take its record from');
      if (error.reason === 'ref_not_usable' && !error.refIsBroken) return without('save_not_usable', `its last save, ${this.repo.name}, has something else than a file in the place of one of the record's`);
      if (!error.refIsBroken) return without('save_not_usable', `git did not read its last save, ${this.repo.name}`);
      return without('save_not_usable', `its ref here, ${this.repo.name}, cannot be used. Delete it, with ${deleteRefHint(this.repo.name, workingDirectory)}, get it with ${fetch}, and resume the run`);
    }

    const { state: savedState, log: savedLog, plan } = saved;
    const [ours, theirs] = [stateHere, savedState].map(parseObject);
    const isOvertaken = ours?.error_code === 'other_runner';
    let logHere = '';
    let isLogReadable = true;
    try {
      logHere = readEventLog(path.join(planDir, this.logName));
    } catch {
      // It is no plain file. Writing in its place is refused, and so is the start
      isLogReadable = false;
    }
    const [logName, stateName] = [this.logName, this.stateName];
    const here = { state: ours, log: logHere, session: seen.session };
    const inSave = { state: theirs, log: savedLog?.toString('utf-8') ?? '' };
    const again = stepsRunAgain(here, inSave);
    if (!replace && this.isNoState(stateHere)) throw recordNotReadable(runId, statePath, this.planPath, again);
    if (!replace && isOvertaken) throw copyRefused(runId, this.planPath, again);
    if (!isLogReadable && !replace && stateHere !== undefined && hasPlan) return undefined;

    const log = compareLogs(here.log, inSave.log);
    const isState = stateHere !== undefined && !this.isNoState(stateHere) && !isOvertaken;
    const standing = isState ? compareRecords(here, inSave) : undefined;
    let what: { why: Restore['why']; names: string[] };
    if (standing === 'goes_on') {
      if (hasPlan) return undefined;
      what = { why: 'plan', names: [] };
    } else if (ours?.status === 'completed' && theirs?.status !== 'completed') {
      throw this.refusal('record_complete', `its record here is complete, and its last save, ${this.repo.name}, is not, and the record here does not go on from it. No save that is not complete takes the place of a complete record. To go on from that save all the same, move the record here away`);
    } else if (replace) {
      // The save as a whole, so that what is kept is a whole record too
      const names = this.writeOrder(log);
      what = { why: names.some((name) => this.readHere(name) !== undefined) ? 'replaced' : 'missing', names };
    } else if (standing === undefined) {
      // Nothing is known of what was done here but the log
      if (log === 'differs') throw unlikeLastSave(runId, 'logs_differ', this.planPath, again);
      if (hasEndedSteps(here, inSave)) throw unlikeLastSave(runId, 'state_gone', this.planPath, again);
      // One that is longer stays beside the state
      what = { why: 'missing', names: log === 'longer' ? [stateName] : [logName, stateName] };
    } else {
      // Nothing that runs again was finished, and git holds all that is overwritten. Else only a person can ask for it
      const names = standing === 'state_behind' ? [stateName] : [stateName, logName];
      const isSafe = standing !== 'logs_differ' && again.length === 0 && !hasEndedSteps(here, inSave) && await this.isHeld(names, tip);
      if (!isSafe) throw unlikeLastSave(runId, standing, this.planPath, again);
      what = { why: standing === 'state_behind' ? 'state' : 'behind', names };
    }

    const planId = parseRunId(runId)?.planId;
    const savedPlan = plan ? parsePlan(plan, planId) : null;
    if (plan && !savedPlan) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no plan of this run that can be run`);
    const state = parseState(savedState, runId, savedPlan ?? parsePlan(this.readHere(this.planPath) ?? Buffer.alloc(0), planId));
    if (!state) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no state of this run that it can go on from`);
    const files = what.names.flatMap((name) => {
      // A save without a log is from a run whose log could not be written. It takes the place of one here only when that is asked for
      const content = name === stateName ? savedState : savedLog ?? (what.why === 'replaced' && this.readHere(name) ? Buffer.alloc(0) : undefined);
      return content ? [{ name, content }] : [];
    });
    return { seen, why: what.why, state: what.why === 'plan' ? ours as unknown as RunState : state, saved: state, files, again: what.why === 'replaced' ? again : [], plan, tip };
  }

  /**
   * The state and the log in the order in which they are written when a person asked for the save.
   * Each leaves a restore that was cut off as one that is refused: a log that is complete beside
   * an old state would count for it, and so would a log with more lines beside the new state.
   */
  private writeOrder(log: LogOnDisk): string[] {
    return log === 'longer' ? [this.logName, this.stateName] : [this.stateName, this.logName];
  }

  /** Whether git holds each of these files as it is here: in a save of this run, or in the commit that is checked out */
  private async isHeld(names: string[], tip: string): Promise<boolean> {
    const folder = fs.realpathSync(this.options.planDir);
    for (const name of names) {
      const content = this.readHere(name);
      if (content === undefined) continue;
      // The content is compared, and not what the index says of the file: that can be told to look away
      const inHead = await runGit(folder, ['cat-file', 'blob', `HEAD:./${name}`], { maxBuffer: 2 * content.length + 1024 });
      if (inHead.code === 0 && isSameContent(inHead.output, content)) continue;
      if (!await this.repo.isInSave(tip, name, content)) return false;
    }
    return true;
  }

  /** Whether a state file is here that holds no state */
  private isNoState(content: Buffer | undefined): boolean {
    return content !== undefined && typeof parseObject(content)?.run_id !== 'string';
  }

  /** See that no other worktree of the repository has the run's record, in the same folder. @throws RunNotStartedError */
  private async checkElsewhere(): Promise<void> {
    const { planDir, workingDirectory } = this.options;
    const top = await git(workingDirectory, ['rev-parse', '--show-toplevel']);
    const listing = await git(workingDirectory, ['worktree', 'list', '--porcelain']);
    if (!top || listing === null) throw this.refusal('record_elsewhere', 'git did not say whether another worktree of this repository has its record');
    const here = fs.realpathSync(top);
    const folder = path.join(path.relative(here, fs.realpathSync(workingDirectory)), path.relative(workingDirectory, planDir));
    const there: string[] = [];
    for (const line of listing.split('\n')) {
      const root = line.startsWith('worktree ') ? line.slice('worktree '.length) : '';
      const planPath = path.join(root, folder, 'plan.json');
      try {
        if (!root || !statusOf(path.join(path.dirname(planPath), this.stateName)) || fs.realpathSync(root) === here) continue;
      } catch {
        // Nobody here can resume a run in a worktree that cannot be read
        continue;
      }
      there.push(shellWord(planPath));
    }
    if (there.length === 0) return;
    const [worktrees, have] = there.length === 1 ? ['another worktree', 'has'] : [`${there.length} other worktrees`, 'have'];
    const isHere = this.readHere(this.stateName) !== undefined;
    throw this.refusal('record_elsewhere', `${worktrees} of this repository ${have} its record${isHere ? ' too, and which one counts is not known' : ', and it is not here'}. `
      + `${isHere ? 'Resume it where it ran last' : 'Say where it is to go on'}: give this command the path of the plan in that place. There: ${there.join(', ')}. Here: ${shellWord(this.planPath)}`);
  }

  private refusal(reason: RunNotStartedReason, why: string): RunNotStartedError {
    return new RunNotStartedError(this.options.runId, reason, why);
  }

  /** A file of the plan's folder, or one by its own path. Undefined when there is none, and empty when it cannot be read as one */
  private readHere(name: string): Buffer | undefined {
    const file = path.resolve(this.options.planDir, name);
    if (!statusOf(file)) return undefined;
    try {
      return readSummaryFile(path.join(fs.realpathSync(path.dirname(file)), path.basename(file)));
    } catch {
      return Buffer.alloc(0);
    }
  }

  /** The plan, when there is none here. @throws RunNotStartedError when another one is, or none at all */
  private planToWrite(saved: Buffer | undefined): RecordFile[] {
    const file = this.planPath;
    const here = this.readHere(file);
    if (here === undefined) {
      if (!saved) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no plan, and there is none at ${file}`);
      return [{ name: 'plan.json', content: saved }];
    }
    if (saved && !isSameContent(here, saved)) {
      throw this.refusal('plan_differs', `the plan at ${file} is not the one in its last save, ${this.repo.name}. Move it away to go on with the plan of the save`);
    }
    return [];
  }

  /** See that the commit which the run's work stands on is here. @throws RunNotStartedError */
  private async checkWork(state: RunState): Promise<void> {
    const commit: unknown = state.work?.commit ?? null;
    if (commit === null) return;
    if (typeof commit !== 'string' || !FACT_FORMS.commit.test(commit)) {
      throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, names no commit that its work stands on`);
    }
    const isHere = await this.repo.run(['cat-file', '-e', `${commit}^{commit}`]);
    if (isHere.code === null) throw this.refusal('work_not_here', `git did not say whether commit ${commit}, which its work stands on, is here`);
    if (isHere.code !== 0) {
      throw this.refusal('work_not_here', `commit ${commit}, which its work stands on, is not in this repository. Get it with ${fetchCommand(this.options.runId, this.options.workingDirectory)}, and resume the run`);
    }
    const isInHead = await runGit(this.options.workingDirectory, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    if (isInHead.code === null) throw this.refusal('work_not_here', `git did not say whether the checkout here contains commit ${commit}, which its work stands on`);
    if (isInHead.code !== 0) {
      throw this.refusal('work_not_here', `the checkout here does not contain commit ${commit}, which its work stands on. Check it out, or a branch that holds it, and resume the run`);
    }
  }

  /**
   * Write the files, all or none of them.
   * @param keep - Whether to keep what they replace in the run's detail first
   * @param seen - The record that was decided on. Another one is not overwritten
   * @returns The folder it is kept in
   * @throws RunNotStartedError when they cannot be written, when what they replace cannot be
   *   kept, and when the record changed since. The record is then as it was
   */
  private write(files: RecordFile[], keep: boolean, seen: Seen): string | undefined {
    const { runId, planDir, workingDirectory } = this.options;
    /** What takes back each thing that was done, the last one first */
    const undo: Array<() => void> = [];
    let isUndone = true;
    let why = `its files could not be written into ${planDir}`;
    const makeFolder = (dir: string): void => {
      const made = fs.mkdirSync(dir, { recursive: true });
      if (made !== undefined) undo.unshift(() => fs.rmSync(made, { recursive: true, force: true }));
    };
    try {
      makeFolder(planDir);
      const realDir = fs.realpathSync(planDir);
      const runDir = path.join(realDir, this.suffix);
      const isRunDir = statusOf(runDir);
      // A link could lead out of the project
      if (path.dirname(realDir) !== fs.realpathSync(path.dirname(path.resolve(planDir)))) throw new Error('It is a link that leads out');
      if (isRunDir && !isRunDir.isDirectory()) throw new Error('It is not a folder');
      makeFolder(runDir);
      // Git ignores the folder that the files are made in, and the next restore removes one that is left
      const making = path.join(runDir, MAKING_DIR);
      fs.rmSync(making, { recursive: true, force: true });
      undo.unshift(() => fs.rmSync(making, { recursive: true, force: true }));
      fs.mkdirSync(making);
      fs.writeFileSync(path.join(making, '.gitignore'), '*\n', { flag: 'wx' });
      const ready = files.map(({ name, content }): { file: string; temporary: string; before?: Buffer } => {
        const file = path.join(realDir, name);
        const status = statusOf(file);
        if (status && !status.isFile()) throw new Error('It is not a plain file');
        const before = status && fs.readFileSync(file);
        const temporary = path.join(making, path.basename(name));
        fs.writeFileSync(temporary, content, { flag: 'wx' });
        return { file, temporary, before };
      });
      let kept: string | undefined;
      if (keep) {
        const detail = new RunDetail({ runId, statePath: path.join(planDir, this.stateName), stepAttempts: () => 0 }, { workingDirectory });
        kept = detail.keepReplaced(ready.flatMap(({ file, before }) => (before ? [{ name: path.basename(file), content: before }] : [])));
        if (kept === undefined) {
          why = `what the save would replace could not be kept in ${detail.dir}, and may be in no save. See that this folder can be written and that git ignores it, or move the record away yourself`;
          throw new Error('It is not kept');
        }
        const folder = kept;
        // Else it is the only copy
        undo.unshift(() => { if (isUndone) fs.rmSync(folder, { recursive: true, force: true }); });
      }
      // All of it before the first file gets its place, and nothing waits from here on. Git was
      // asked for the files that were seen, and a file that came since may be in no save
      if (!this.isUnchanged(seen)) throw recordChanged(runId);
      for (const { file, temporary, before } of ready) {
        fs.renameSync(temporary, file);
        undo.unshift(() => (before ? fs.writeFileSync(file, before) : fs.rmSync(file, { force: true })));
      }
      try {
        fs.rmSync(making, { recursive: true, force: true });
      } catch {
        // Git ignores it
      }
      return kept;
    } catch (error) {
      for (const step of undo) {
        try {
          step();
        } catch {
          // The next one is not held up
          isUndone = false;
        }
      }
      throw error instanceof RunNotStartedError ? error : this.refusal('not_written', why);
    }
  }
}

/**
 * Whether a path is the place of a run in a project: the one that the run's ID leads to there.
 * Only a work tree of the repository that `directory` is in counts. Nothing need be at the path.
 */
export async function isRunPlace(planPath: string, runId: string, directory: string): Promise<boolean> {
  const root = getPlanRoot(planPath);
  if (root === null || !parseRunId(runId) || !statusOf(root)) return false;
  if (findProjectRoot(root) !== root || getPlanPath(runId, root) !== path.resolve(planPath)) return false;
  const commonDir = async (cwd: string): Promise<string | undefined> => {
    const dir = await git(cwd, ['rev-parse', '--git-common-dir']);
    return dir ? fs.realpathSync(path.resolve(cwd, dir)) : undefined;
  };
  const theirs = await git(root, ['rev-parse', '--show-toplevel']) ? await commonDir(root) : undefined;
  return theirs !== undefined && theirs === await commonDir(directory);
}

/**
 * Write the record of a run from its last save when it is not here, is older, or is to be
 * replaced. Call it before the run's state is loaded.
 * @throws RunNotStartedError when the run cannot go on here. The working tree, the refs and
 *   the remote are then as they were
 */
export async function restoreRun(options: RunRestoreOptions): Promise<RunRestoreOutcome> {
  return new RunRestorer(options).run();
}
