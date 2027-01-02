/**
 * @fractary/faber - Run Restore
 *
 * Writes the record of a run into the working tree from the newest save on the run's ref
 * in this repository, so that the run can go on here:
 *
 *   plan.json, state-{run_suffix}.json, {run_suffix}/events.jsonl    bytes as in the save
 *
 * It does so when the record is not here, and when the one here is older than that save
 * and holds nothing that the save lacks. Any other record here is replaced only when the
 * caller asks for it, and is then kept in the run's local detail. Nothing is fetched, and
 * no branch, ref or other file is touched. All that can refuse a restore is looked at
 * before the first file is written. `RunSaver.claim` comes after it, as for any resume.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { RunSaveMode } from '../defaults.js';
import { parseRunId } from '../paths.js';
import { RunAlive } from './run-alive.js';
import { RunDetail, statusOf } from './run-detail.js';
import { FACT_FORMS } from './run-facts.js';
import { runGit } from './run-git.js';
import { ASK_TIMEOUT_MS, NotSaved, RunRef, compareLogs, readEventLog, readSummaryFile, updatedAt } from './run-ref.js';
import { RunNotStartedError, deleteRefHint, fetchCommand, otherRunnerAlive, remoteAhead, unlikeLastSave } from './run-save.js';
import type { RunNotStartedReason } from './run-save.js';
import { RunStateStore } from './run-state.js';
import type { RunState } from './run-state.js';

export interface RunRestoreOptions {
  runId: string;
  /** The plan's folder, where the record is or will be */
  planDir: string;
  /** Directory the run's steps will work in. Its repository has the ref, and its checkout must contain the work */
  workingDirectory: string;
  /** How the run will be saved. But for `local`, the remote is asked whether it has a newer save */
  mode: RunSaveMode;
  /** Replace a record here that differs from the save, or that was refused */
  replace?: boolean;
  /** Write nothing, and say what would be done. The plan of the save is in the outcome */
  dryRun?: boolean;
  /** Called with the state in the save before anything is written. What it throws refuses the restore */
  check?: (state: RunState) => void;
}

export interface RunRestoreOutcome {
  /** Why the record was restored: it was not here, it was older, or its replacement was asked for. Undefined when it was not */
  restored?: 'missing' | 'behind' | 'replaced';
  /** Number of changed paths that were in no commit at the save, and are in no save. 0 when git did not say */
  unsaved: number;
  /** With `replaced`: the folder that has what was replaced, or null when it could not be written */
  kept?: string | null;
  /** With `dryRun`: the plan of the save */
  plan?: string;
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
  state: RunState;
  /** What is written, in this order. A restore that is cut off is then seen as one: the state is the last */
  files: RecordFile[];
  plan?: Buffer;
  tip: string;
}

/** Text with the same line breaks and none at its end. A checkout or an editor can change them */
const plain = (content: Buffer): string => content.toString('utf-8').replace(/\r\n/g, '\n').replace(/\n$/, '');

/** The state in a save, or null when it is not the state of the run */
function parseState(content: Buffer | undefined, runId: string): RunState | null {
  try {
    const state = JSON.parse(content?.toString('utf-8') ?? '') as RunState | null;
    return state?.run_id === runId && typeof state.phases === 'object' && state.phases !== null ? state : null;
  } catch {
    return null;
  }
}

/** Restores the record of one run */
class RunRestorer {
  private readonly repo: RunRef;
  private readonly suffix: string;
  private readonly stateName: string;
  private readonly logName: string;

  /** @throws Error if the run ID is not plan-scoped */
  constructor(private readonly options: RunRestoreOptions) {
    const { runId, planDir, workingDirectory } = options;
    this.stateName = path.basename(RunStateStore.statePathFor(planDir, runId));
    this.suffix = parseRunId(runId)?.suffix ?? '';
    this.logName = `${this.suffix}/events.jsonl`;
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
    this.options.check?.(state);
    const planFile = this.planToWrite(plan);
    await this.checkWork(state);
    const unsaved = state.work?.unsaved;
    const outcome: RunRestoreOutcome = { restored: why, unsaved: typeof unsaved === 'number' ? unsaved : 0 };
    if (this.options.dryRun) return { ...outcome, plan: plan?.toString('utf-8') };
    if (this.options.mode !== 'local') {
      const answer = await this.repo.ask(restore.tip, Date.now() + ASK_TIMEOUT_MS);
      // A remote that does not say is for the start to report
      if (answer === 'ahead') throw remoteAhead(this.options.runId, 'not_among');
    }
    const kept = this.write([...planFile, ...restore.files], why === 'replaced');
    return { ...outcome, ...(why === 'replaced' && { kept }) };
  }

  /**
   * Whether the record here is to be restored, and from what.
   * @returns Undefined when it stays as it is: it goes on from the save, or the start refuses it
   * @throws RunNotStartedError when there is nothing to go on from
   */
  private async decide(): Promise<Restore | undefined> {
    const { runId, planDir, replace = false } = this.options;
    const stateHere = this.readHere(this.stateName);
    /** Nothing is known of a save. With a record here, that is for the start to deal with */
    const without = (reason: RunNotStartedReason, why: string): undefined => {
      if (stateHere !== undefined && !replace) return undefined;
      throw this.refusal(reason, why);
    };
    const nothingHere = `${stateHere === undefined ? 'neither its record nor its ref is here' : `its ref, ${this.repo.name}, is not here`}. Get the ref with ${fetchCommand(runId)}, and resume the run`;
    let tip: string | null;
    let saved: { state?: Buffer; log?: Buffer; plan?: Buffer };
    try {
      await this.repo.find();
      tip = await this.repo.read();
      if (tip === null) return without('no_record', nothingHere);
      const open = await this.repo.open(tip);
      saved = { state: await open(this.stateName), log: await open(this.logName), plan: await open('plan.json') };
    } catch (error) {
      if (!(error instanceof NotSaved)) throw error;
      if (error.reason === 'no_repository') return without('no_record', 'this is no git repository, or git cannot be run here, so there is no ref to take its record from');
      if (error.reason === 'run_id_form') return without('no_record', 'the ID of its plan is not in FABER\'s form, so there is no ref to take its record from');
      if (!error.refIsBroken) return without('save_not_usable', `git did not read its last save, ${this.repo.name}`);
      return without('save_not_usable', `its ref here, ${this.repo.name}, cannot be used. Delete it, with ${deleteRefHint(this.repo.name)}, get it with ${fetchCommand(runId)}, and resume the run`);
    }

    // A copy that another runner overtook is not older: it went on by itself
    if (!replace && stateHere && parseState(stateHere, runId)?.error_code === 'other_runner') return undefined;
    const { state: savedState, log: savedLog = Buffer.alloc(0), plan } = saved;
    let logHere: string;
    try {
      logHere = readEventLog(path.join(planDir, this.logName));
    } catch {
      // It is no plain file. Writing in its place is refused, and so is the start
      if (stateHere !== undefined && !replace) return undefined;
      logHere = '';
    }
    const log = compareLogs(logHere, savedLog.toString('utf-8'));
    /** Whether it has lines that the save lacks */
    const isLonger = log === 'continues' && plain(Buffer.from(logHere)) !== plain(savedLog);
    let why: Restore['why'] = replace && (log === 'differs' || isLonger) ? 'replaced' : 'missing';
    if (stateHere !== undefined) {
      const [now, then] = [stateHere, savedState].map((state) => Date.parse(updatedAt(state?.toString('utf-8'))));
      // With a state that is newer, or that cannot be read, something could be lost
      const isBehind = log === 'behind' ? now <= then : log === 'continues' && now < then;
      if (!replace && !isBehind) return undefined;
      why = replace ? 'replaced' : 'behind';
    } else if (log === 'differs' && !replace) {
      throw unlikeLastSave(runId, 'differs');
    }

    const state = parseState(savedState, runId);
    if (!state || !savedState) throw this.refusal('save_not_usable', `its last save, ${this.repo.name}, holds no state of this run`);
    // A longer log goes on from the one in the save, so it can stay beside the state from there
    const files = [...(saved.log && (replace || !isLonger) ? [{ name: this.logName, content: saved.log }] : []), { name: this.stateName, content: savedState }];
    if (why === 'replaced' && files.every(({ name, content }) => this.readHere(name)?.equals(content))) return undefined;
    return { why, state, files, plan, tip };
  }

  private refusal(reason: RunNotStartedReason, why: string): RunNotStartedError {
    return new RunNotStartedError(this.options.runId, reason, why);
  }

  /** A file of the plan's folder. Undefined when there is none, and empty when it cannot be read as one */
  private readHere(name: string): Buffer | undefined {
    const file = path.join(this.options.planDir, name);
    if (!statusOf(file)) return undefined;
    try {
      return readSummaryFile(path.join(fs.realpathSync(path.dirname(file)), path.basename(file)));
    } catch {
      return Buffer.alloc(0);
    }
  }

  /** The plan, when there is none here. @throws RunNotStartedError when another one is, or none at all */
  private planToWrite(saved: Buffer | undefined): RecordFile[] {
    const here = this.readHere('plan.json');
    const file = path.join(this.options.planDir, 'plan.json');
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
   * @returns The folder it is kept in, or null when it is not kept
   * @throws RunNotStartedError when they cannot be written. The folder is then as it was
   */
  private write(files: RecordFile[], keep: boolean): string | null {
    const { runId, planDir, workingDirectory } = this.options;
    /** What takes back each thing that was done, the last one first */
    const undo: Array<() => void> = [];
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
      if (isRunDir && !isRunDir.isDirectory()) throw new Error('It is not a folder');
      makeFolder(runDir);
      const ready = files.map(({ name, content }): { file: string; temporary: string; before?: Buffer } => {
        const file = path.join(realDir, name);
        const status = statusOf(file);
        if (status && !status.isFile()) throw new Error('It is not a plain file');
        const before = status && fs.readFileSync(file);
        const temporary = `${file}.${process.pid}.tmp`;
        undo.unshift(() => fs.rmSync(temporary, { force: true }));
        fs.rmSync(temporary, { force: true });
        fs.writeFileSync(temporary, content, { flag: 'wx' });
        return { file, temporary, before };
      });
      const detail = new RunDetail({ runId, statePath: path.join(planDir, this.stateName), stepAttempts: () => 0 }, { workingDirectory });
      const replaced = ready.flatMap(({ file, before }) => (before ? [{ name: path.basename(file), content: before }] : []));
      const kept = keep ? detail.keepReplaced(replaced) ?? null : null;
      for (const { file, temporary, before } of ready) {
        fs.renameSync(temporary, file);
        undo.unshift(() => (before ? fs.writeFileSync(file, before) : fs.rmSync(file, { force: true })));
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
      throw this.refusal('not_written', `its files could not be written into ${planDir}`);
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
