/**
 * @fractary/faber - Run Restore
 *
 * Writes the record of a run into the working tree from the newest save on the run's ref
 * in this repository, so that the run can go on here:
 *
 *   plan.json, state-{run_suffix}.json, {run_suffix}/events.jsonl    bytes as in the save
 *
 * It does so when the record or its plan is not here, and when the one here is older than
 * that save and holds nothing that the save lacks. Any other record here is replaced only
 * when the caller asks for it, and only once it is kept in the run's local detail. Nothing
 * is fetched, and no branch, ref or other file is touched. All that can refuse a restore
 * is looked at before the first file is written: the save itself too. `RunSaver.claim` comes after it, as for any resume.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { RunSaveMode } from '../defaults.js';
import { parseRunId } from '../paths.js';
import { RunAlive } from './run-alive.js';
import { RunDetail, statusOf } from './run-detail.js';
import { RUN_PHASES } from './run-events.js';
import { FACT_FORMS } from './run-facts.js';
import { git, runGit } from './run-git.js';
import { ASK_TIMEOUT_MS, NotSaved, RunRef, compareLogs, readEventLog, readSummaryFile, updatedAt } from './run-ref.js';
import {
  RunNotStartedError, copyRefused, deleteRefHint, fetchCommand, otherRunnerAlive, remoteAhead, restoreCommand, resumeCommand, unlikeLastSave,
} from './run-save.js';
import type { RunNotStartedReason } from './run-save.js';
import { RunStateStore } from './run-state.js';
import type { RunState, RunStatus } from './run-state.js';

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
  /** Replace a record here that differs from the save, or that was refused */
  replace?: boolean;
  /** Nobody named the plan's folder: a record that is not here is not written when another worktree of the repository has it */
  checkWorktrees?: boolean;
  /** Write nothing, and say what would be done. The plan of the save is in the outcome */
  dryRun?: boolean;
  /** Called with the state that the run is to go on from, and the plan in the save, before anything is written. What it throws refuses the restore */
  check?: (state: RunState, plan: SavedPlan | undefined) => void;
}

export interface RunRestoreOutcome {
  /**
   * Why the record was restored: it was not here, it was older, or its replacement was asked for.
   * With `plan`, only the plan was not here, and only it was written. Undefined when nothing was
   */
  restored?: 'missing' | 'behind' | 'replaced' | 'plan';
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
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The object in a JSON file, or null when it holds none */
function parseObject(content: Buffer | undefined): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(content?.toString('utf-8') ?? '');
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The state in a save, or null when it is not one of the run that a runner can go on from */
function parseState(content: Buffer | undefined, runId: string): RunState | null {
  const state = parseObject(content);
  return state !== null && state.run_id === runId && state.plan_id === parseRunId(runId)?.planId && STATUSES.has(state.status)
    && Array.isArray(state.steps_completed) && isObject(state.phases)
    && Object.values(state.phases).every((phase) => isObject(phase) && isObject(phase.steps) && Object.values(phase.steps).every(isObject))
    ? state as unknown as RunState : null;
}

/** The plan in a save, or null when it is not the run's, or cannot be run */
function parsePlan(content: Buffer, planId: string | undefined): SavedPlan | null {
  const plan = parseObject(content);
  const phases = isObject(plan?.workflow) ? plan.workflow.phases : undefined;
  if (plan === null || !isObject(phases) || (plan.id || planId) !== planId) return null;
  const canRun = RUN_PHASES.every((name) => {
    const phase = phases[name];
    return isObject(phase) && (!phase.enabled || (Array.isArray(phase.steps) && phase.steps.every(isObject)));
  });
  return canRun ? plan as unknown as SavedPlan : null;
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
    if (this.options.checkWorktrees && why !== 'plan' && this.readHere(this.stateName) === undefined) await this.checkElsewhere();
    // With its plan alone missing, the record here goes on from where it is
    if (why !== 'plan') await this.checkWork(state);
    const unsaved = why === 'plan' ? 0 : state.work?.unsaved;
    const outcome: RunRestoreOutcome = { restored: why, unsaved: typeof unsaved === 'number' ? unsaved : 0 };
    if (this.options.dryRun) return { ...outcome, plan: plan?.toString('utf-8') };
    if (this.options.mode !== 'local') {
      const answer = await this.repo.ask(restore.tip, Date.now() + ASK_TIMEOUT_MS);
      // A remote that does not say is for the start to report
      if (answer === 'ahead') throw remoteAhead(this.options.runId, 'not_among');
    }
    const kept = this.write([...planFile, ...restore.files], why === 'replaced');
    return { ...outcome, ...(kept !== undefined && { kept }) };
  }

  /**
   * Whether the record here is to be restored, and from what.
   * @returns Undefined when it stays as it is: it goes on from the save, or the start refuses it
   * @throws RunNotStartedError when there is nothing to go on from
   */
  private async decide(): Promise<Restore | undefined> {
    const { runId, planDir, replace = false } = this.options;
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
    const nothingHere = `${stateHere === undefined ? 'neither its record nor its ref is here' : !hasPlan ? `neither its plan nor its ref, ${this.repo.name}, is here` : `its ref, ${this.repo.name}, is not here`}. Get the ref with ${fetchCommand(runId)}, and resume the run`;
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
      return without('save_not_usable', `its ref here, ${this.repo.name}, cannot be used. Delete it, with ${deleteRefHint(this.repo.name)}, get it with ${fetchCommand(runId)}, and resume the run`);
    }

    // A copy that another runner overtook is not older: it went on by itself
    if (!replace && parseObject(stateHere)?.error_code === 'other_runner') {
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
    const log = compareLogs(logHere, savedLog.toString('utf-8'));
    let why: Restore['why'] = replace && (log === 'differs' || log === 'longer') ? 'replaced' : 'missing';
    if (stateHere !== undefined) {
      const [now, then] = [stateHere, savedState].map((state) => Date.parse(updatedAt(state?.toString('utf-8'))));
      // With a state that is newer, something could be lost. A log with more lines is not behind, whatever a clock says
      const isBehind = log === 'behind' ? now <= then : log === 'same' && now < then;
      if (!replace && !isBehind) {
        if (hasPlan) return undefined;
        // The start would refuse it. Without its plan it does not get there
        if (log === 'behind' || log === 'differs') throw unlikeLastSave(runId, log, this.planPath);
        why = 'plan';
      } else {
        why = replace ? 'replaced' : 'behind';
      }
    } else if (log === 'differs' && !replace) {
      throw unlikeLastSave(runId, 'differs', this.planPath);
    }

    const state = parseState(savedState, runId);
    if (!state || !savedState) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no state of this run that it can go on from`);
    if (plan && !parsePlan(plan, parseRunId(runId)?.planId)) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no plan of this run that can be run`);
    const stateFile = { name: this.stateName, content: savedState };
    // A longer log goes on from the one in the save, so it can stay beside the state from there
    const logFile = saved.log && (replace || log !== 'longer') ? [{ name: this.logName, content: saved.log }] : [];
    if (why === 'replaced' && [stateFile, ...logFile].every(({ name, content }) => this.readHere(name)?.equals(content))) {
      if (hasPlan) return undefined;
      why = 'plan';
    }
    const files = { plan: [], replaced: [stateFile, ...logFile], behind: [...logFile, stateFile], missing: [...logFile, stateFile] }[why];
    return { why, state: why === 'plan' ? parseObject(stateHere) as unknown as RunState : state, files, plan, tip };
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
    for (const line of listing.split('\n')) {
      const root = line.startsWith('worktree ') ? line.slice('worktree '.length) : '';
      const planPath = path.join(root, folder, 'plan.json');
      if (!root || !statusOf(path.join(path.dirname(planPath), this.stateName)) || fs.realpathSync(root) === here) continue;
      throw this.refusal('record_elsewhere', `its record is in another worktree of this repository, ${root}, and not here. Resume it there, with \`${resumeCommand(runId, planPath)}\``);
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
      throw this.refusal('work_not_here', `commit ${commit}, which its work stands on, is not in this repository. Get it with ${fetchCommand(this.options.runId)}, and resume the run`);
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
 * Write the record of a run from its last save when it is not here, is older, or is to be
 * replaced. Call it before the run's state is loaded.
 * @throws RunNotStartedError when the run cannot go on here. The working tree, the refs and
 *   the remote are then as they were
 */
export async function restoreRun(options: RunRestoreOptions): Promise<RunRestoreOutcome> {
  return new RunRestorer(options).run();
}
