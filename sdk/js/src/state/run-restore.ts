/**
 * @fractary/faber - Run Restore
 *
 * Writes the record of a run into the working tree from the newest save on the run's ref
 * in this repository, so that the run can go on here:
 *
 *   plan.json, state-{run_suffix}.json, {run_suffix}/events.jsonl    bytes as in the save
 *
 * It does so when the record or its plan is not here, and when the state or the log here is
 * older than the one in that save and holds nothing that the save lacks (run-progress.ts
 * decides that). A record that went another way is replaced only when the caller asks for it,
 * and only once it is kept in the run's local detail. One that goes on from the save is never
 * replaced, nor one that is complete by a save that is not. Nothing is fetched, and no branch, ref or other file is touched. All that can refuse a restore
 * is looked at before the first file is written: the save itself too. `RunSaver.claim` comes after it, as for any resume.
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
import { compareRecords, isObject, isOlder, parseJson } from './run-progress.js';
import { ASK_TIMEOUT_MS, NotSaved, RunRef, compareLogs, readEventLog, readSummaryFile } from './run-ref.js';
import {
  RunNotStartedError, copyRefused, deleteRefHint, fetchCommand, otherRunnerAlive, remoteAhead, restoreCommand, resumeThere, unlikeLastSave,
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
  /** Replace a record here that went another way than the save, that was refused, or that cannot be read. One that goes on from the save stays */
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
   * With `state`, `log` and `plan`, only that one was older or not here, and only it was written.
   * Undefined when nothing was
   */
  restored?: 'missing' | 'behind' | 'state' | 'log' | 'replaced' | 'plan';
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

/** What is known before anything is written */
interface Restore {
  why: NonNullable<RunRestoreOutcome['restored']>;
  /** The one the run is to go on from */
  state: RunState;
  /** The one in the save */
  saved: RunState;
  /**
   * What is written, in this order, so that the next resume can tell a restore that was cut off.
   * A missing or older record gets its state last: until then it is still missing or older. One
   * that is replaced gets it first: beside the new state its old log still differs, and the run
   * is refused. The other way, the new log would count for the old state too.
   */
  files: RecordFile[];
  plan?: Buffer;
  tip: string;
}

/** Text with the same line breaks and none at its end. A checkout or an editor can change them */
const plain = (content: Buffer): string => content.toString('utf-8').replace(/\r\n/g, '\n').replace(/\n$/, '');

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
    if (!await this.decide()) return { unsaved: 0 };
    if (this.options.dryRun) return this.restore();
    // No other runner starts while the files are written. The start itself takes the run again
    const alive = new RunAlive(this.repo.aliveFile ?? '');
    try {
      const other = await alive.hold();
      if (other) throw otherRunnerAlive(this.options.runId, other.pid, alive.file);
      return await this.restore();
    } finally {
      alive.end();
    }
  }

  private async restore(): Promise<RunRestoreOutcome> {
    // Once more: a runner can have ended between the first look and now
    const restore = await this.decide();
    if (!restore) return { unsaved: 0 };
    const { why, state, plan } = restore;
    this.options.check?.(state, plan && (parsePlan(plan, parseRunId(this.options.runId)?.planId) ?? undefined));
    const planFile = this.planToWrite(plan);
    if (this.options.checkWorktrees) await this.checkElsewhere();
    // With its plan alone missing, the record here goes on from where it is
    if (why !== 'plan') await this.checkWork(restore.saved);
    const unsaved = why === 'plan' || why === 'log' ? 0 : state.work?.unsaved;
    const outcome: RunRestoreOutcome = { restored: why, unsaved: typeof unsaved === 'number' ? unsaved : 0 };
    if (this.options.dryRun) return { ...outcome, plan: plan?.toString('utf-8') };
    if (this.options.mode !== 'local') {
      const answer = await this.repo.ask(restore.tip, Date.now() + ASK_TIMEOUT_MS);
      // A remote that does not say is for the start to report
      if (answer === 'ahead') throw remoteAhead(this.options.runId, 'not_among', this.options.workingDirectory);
    }
    const kept = this.write([...planFile, ...restore.files], why === 'replaced');
    return { ...outcome, ...(kept !== undefined && { kept }) };
  }

  /**
   * Whether the record here is to be restored, and from what.
   * @returns Undefined when it stays as it is: it goes on from the save, or the start refuses it
   * @throws RunNotStartedError when there is nothing to go on from, and when the start would not
   *   get to refuse it, or the save may not replace it
   */
  private async decide(): Promise<Restore | undefined> {
    const { runId, planDir, workingDirectory, replace = false } = this.options;
    const fetch = fetchCommand(runId, workingDirectory);
    const stateHere = this.readHere(this.stateName);
    const hasPlan = this.readHere(this.planPath) !== undefined;
    if (!replace && this.isNoState(stateHere)) {
      throw this.refusal('record_not_readable', `its state file here, ${path.join(planDir, this.stateName)}, holds no state: it is empty or damaged. Put the last save of the run in its place with ${restoreCommand(runId, this.planPath)}`);
    }
    /** Nothing is known of a save. With a record here, that is for the start to deal with */
    const without = (reason: RunNotStartedReason, why: string): undefined => {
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

    // A copy that another runner overtook is not older: it went on by itself
    const ours = parseObject(stateHere);
    const isOvertaken = ours?.error_code === 'other_runner';
    if (!replace && isOvertaken) {
      if (hasPlan) return undefined;
      throw copyRefused(runId, this.planPath);
    }
    const { state: savedState, log: savedLog = Buffer.alloc(0), plan } = saved;
    let logHere: string;
    try {
      logHere = readEventLog(path.join(planDir, this.logName));
    } catch {
      // It is no plain file. Writing in its place is refused, and so is the start
      if (stateHere !== undefined && hasPlan && !replace) return undefined;
      logHere = '';
    }
    const [logName, stateName] = [this.logName, this.stateName];
    const theirs = parseObject(savedState);
    const log = compareLogs(logHere, savedLog.toString('utf-8'));
    /** What is written. The state last, but for a record that is replaced */
    let what: { why: Restore['why']; names: string[] };
    if (stateHere === undefined || this.isNoState(stateHere) || isOvertaken) {
      // Nothing is known of what was done here but the log. One that goes on from the save can stay beside its state
      if (log === 'differs' && !replace) throw unlikeLastSave(runId, 'logs_differ', this.planPath);
      const isReplaced = stateHere !== undefined || log === 'differs';
      const keepsLog = log === 'longer' && !isOvertaken;
      what = { why: isReplaced ? 'replaced' : 'missing', names: keepsLog ? [stateName] : isReplaced ? [stateName, logName] : [logName, stateName] };
    } else {
      const standing = compareRecords({ state: ours, log: logHere }, { state: theirs, log: savedLog.toString('utf-8') });
      if (standing === 'goes_on') {
        if (hasPlan) return undefined;
        what = { why: 'plan', names: [] };
      } else if (isOlder(standing)) {
        what = {
          both_older: { why: 'behind' as const, names: [logName, stateName] },
          state_older: { why: 'state' as const, names: [stateName] },
          log_older: { why: 'log' as const, names: [logName] },
        }[standing];
      } else if (ours?.status === 'completed' && theirs?.status !== 'completed') {
        throw this.refusal('record_complete', `its record here is complete, and its last save, ${this.repo.name}, is not, and the two went on in different ways. No save that is not complete takes the place of a complete record. To go on from that save all the same, move the record here away`);
      } else if (replace) {
        what = { why: 'replaced', names: [stateName, logName] };
      } else {
        // The start would refuse it. Without its plan, or when it is complete, it does not get there
        if (hasPlan && ours?.status !== 'completed') return undefined;
        throw unlikeLastSave(runId, standing, this.planPath);
      }
    }

    const planId = parseRunId(runId)?.planId;
    const savedPlan = plan ? parsePlan(plan, planId) : null;
    if (plan && !savedPlan) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no plan of this run that can be run`);
    const state = parseState(savedState, runId, savedPlan ?? parsePlan(this.readHere(this.planPath) ?? Buffer.alloc(0), planId));
    if (!state) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no state of this run that it can go on from`);
    const contents = { [stateName]: savedState, [logName]: saved.log };
    const files = what.names.flatMap((name) => {
      const content = contents[name];
      return content ? [{ name, content }] : [];
    });
    return { why: what.why, state: what.why === 'plan' || what.why === 'log' ? ours as unknown as RunState : state, saved: state, files, plan, tip };
  }

  /** Whether a state file is here that is a plain one and holds no state. What else can be in its place is for the loader */
  private isNoState(content: Buffer | undefined): boolean {
    return content !== undefined && statusOf(path.join(this.options.planDir, this.stateName))?.isFile() === true
      && typeof parseObject(content)?.run_id !== 'string';
  }

  /** See that no other worktree of the repository has the run's record, in the same folder. @throws RunNotStartedError */
  private async checkElsewhere(): Promise<void> {
    const { runId, planDir, workingDirectory } = this.options;
    const top = await git(workingDirectory, ['rev-parse', '--show-toplevel']);
    const listing = await git(workingDirectory, ['worktree', 'list', '--porcelain']);
    if (!top || listing === null) throw this.refusal('record_elsewhere', 'git did not say whether another worktree of this repository has its record');
    const here = fs.realpathSync(top);
    const folder = path.join(path.relative(here, fs.realpathSync(workingDirectory)), path.relative(workingDirectory, planDir));
    const hasOne = this.readHere(this.stateName) !== undefined;
    for (const line of listing.split('\n')) {
      const root = line.startsWith('worktree ') ? line.slice('worktree '.length) : '';
      const planPath = path.join(root, folder, 'plan.json');
      try {
        if (!root || !statusOf(path.join(path.dirname(planPath), this.stateName)) || fs.realpathSync(root) === here) continue;
      } catch {
        // Nobody here can resume a run in a worktree that cannot be read
        continue;
      }
      const [there, inThis] = [planPath, this.planPath].map((file) => resumeThere(runId, file, this.options.replace));
      throw this.refusal('record_elsewhere', hasOne
        ? `another worktree of this repository, ${root}, has a record of it too, and which one counts is not known. Resume it where it ran last: there with ${there}, or here with ${inThis}`
        : `its record is in another worktree of this repository, ${root}, and not here. Resume it there, with ${there}. To have the run here instead, give the path here: ${inThis}`);
    }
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
    if (saved && plain(here) !== plain(saved)) {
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
   * @returns The folder it is kept in
   * @throws RunNotStartedError when they cannot be written, or what they replace cannot be kept.
   *   The record is then as it was
   */
  private write(files: RecordFile[], keep: boolean): string | undefined {
    const { runId, planDir, workingDirectory } = this.options;
    /** What takes back each thing that was done, the last one first */
    const undo: Array<() => void> = [];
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
      }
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
    } catch {
      for (const step of undo) {
        try {
          step();
        } catch {
          // The next one is not held up
        }
      }
      throw this.refusal('not_written', why);
    }
  }
}

/**
 * Whether a path is the place of a run in a checkout: the one that the run's ID leads to there.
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
