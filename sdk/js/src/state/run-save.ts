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

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { RunSaveMode } from '../defaults.js';
import { PLAN_ID_PATTERN, parseRunId } from '../paths.js';
import { GIT_TIMEOUT_MS, gitEnvironment, openPlain, statusOf } from './run-detail.js';
import { highestEventId } from './run-events.js';
import type { RunPushReason, RunSaveReason, RunWarningCode } from './run-events.js';
import { FACT_FORMS } from './run-facts.js';
import type { RunSaveErrorCode, RunStateStore, RunWork } from './run-state.js';

/** Where the refs of runs are. The name of each is the run's ID */
export const RUN_REF_PREFIX = 'refs/faber/runs/';
/** The remote that saves are pushed to */
export const RUN_SAVE_REMOTE = 'origin';
/** Longest that one push may take. The first one can carry the work's commits too */
export const PUSH_TIMEOUT_MS = 120_000;
/** Longest that the question to the remote may take when a run starts */
const ASK_TIMEOUT_MS = 30_000;
/** Longest that is waited for the rest of an answer once git has exited: another process can hold it open */
const DRAIN_MS = 1_000;
/** How long a call that is over its limit has to end by itself, which lets git remove its lock files */
const STOP_GRACE_MS = 2_000;
/** How long one process can keep others from the liveness file. It needs a few milliseconds, unless it was killed */
const LOCK_LIMIT_MS = 5_000;
/** Longest that a timer can wait */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Largest summary file that is saved */
const MAX_FILE_BYTES = 16 * 1024 * 1024;
/** Most that git may print about the paths that changed */
const MAX_STATUS_BYTES = 16 * 1024 * 1024;
/** Most that is read of any other answer */
const MAX_OUTPUT = 1024 * 1024;
/** How often the liveness file is written while a step runs */
const ALIVE_INTERVAL_MS = 30_000;

/** Who a save names, as its author and its committer */
const IDENTITY = { name: 'FABER runner', email: 'runner@faber.invalid' };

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
  | 'remote_ahead';

/** The run has a runner, or a newer record than this one, so it was not started. No step ran, and its record is as it was */
export class RunNotStartedError extends Error {
  constructor(runId: string, readonly reason: RunNotStartedReason, why: string) {
    super(`Run ${runId} was not started, and its record here is unchanged: ${why}`);
    this.name = 'RunNotStartedError';
  }
}

/** The error for a copy of a record that a runner stopped on because another one continued the run */
export function copyRefused(runId: string): RunNotStartedError {
  return new RunNotStartedError(runId, 'copy_refused', 'a runner stopped on this copy of the record because another one continued the run. Resume it where it ran last');
}

/** Without a code it is about another runner, which the run's own error says too */
type OnWarning = (message: string, code?: RunWarningCode, reason?: RunSaveReason | RunPushReason) => void;

/** Why a save was not written */
class NotSaved extends Error {
  /** @param refIsBroken - Git said that the run's ref is there and names no save */
  constructor(readonly reason: RunSaveReason, readonly refIsBroken = false) {
    super(reason);
  }
}

/**
 * The environment of every call to git here. Nothing asks at the terminal. An askpass
 * program that is set can give the sign-in, as a credential helper can: one that waits
 * for a person ends with the call's time limit.
 */
function saveEnvironment(): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' };
}

interface GitOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  /** Most that git may print. A call that prints more fails */
  maxBuffer?: number;
  timeoutMs?: number;
  /** Whether to read what git prints. A push has a hook that prints too (default true) */
  read?: boolean;
}

interface GitAnswer {
  /** Exit code of git. Null when it did not run, was ended, or printed too much: then nothing is known */
  code: number | null;
  timedOut: boolean;
  output: Buffer;
}

/** The ends of this process that a program in a group of its own does not notice */
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Run git to its end or to a time limit. It is in a group of processes of its own, so that
 * nothing in it can ask at the terminal, and all of it ends at the limit, and when this process
 * ends. It is asked to end first: a git that is killed leaves the lock of a ref behind, and the
 * ref can then not be written any more. Its end is the exit of git: a hook can leave a program
 * running that holds the output open.
 */
function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitAnswer> {
  return new Promise((resolve) => {
    const read = options.read ?? true;
    let child: ChildProcess;
    try {
      child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd, env: { ...saveEnvironment(), ...options.env }, stdio: ['pipe', read ? 'pipe' : 'ignore', 'ignore'], detached: true,
      });
    } catch {
      resolve({ code: null, timedOut: false, output: Buffer.alloc(0) });
      return;
    }
    const parts: Buffer[] = [];
    let size = 0;
    let drain: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let stopped: 'limit' | 'output' | NodeJS.Signals | undefined;
    let settled = false;

    /** @returns Whether any process of the group is left */
    const send = (signal: NodeJS.Signals | 0): boolean => {
      if (child.pid === undefined) return false;
      try {
        return process.kill(-child.pid, signal);
      } catch {
        // No such group, or a system without them
        return process.platform === 'win32' && child.kill(signal);
      }
    };
    const kill = (): void => void send('SIGKILL');
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      for (const each of [timer, drain]) clearTimeout(each);
      clearInterval(poll);
      process.removeListener('exit', kill);
      for (const signal of END_SIGNALS) process.removeListener(signal, onSignal);
      child.stdout?.destroy();
      child.stdin?.destroy();
      child.unref();
      if (stopped && stopped !== 'limit' && stopped !== 'output' && process.listenerCount(stopped) === 0) {
        // Having a listener took the signal's own effect away, which is the end of this process.
        // With another listener, that one decides
        process.kill(process.pid, stopped);
        return;
      }
      resolve({ code: stopped ? null : code, timedOut: stopped === 'limit', output: Buffer.concat(parts) });
    };
    const stop = (why: NonNullable<typeof stopped>): void => {
      const again = stopped !== undefined;
      stopped = why;
      if (again) {
        kill();
        settle(null);
        return;
      }
      clearTimeout(timer);
      send('SIGTERM');
      const until = Date.now() + STOP_GRACE_MS;
      poll = setInterval(() => {
        if (send(0) && Date.now() < until) return;
        kill();
        settle(null);
      }, 20);
    };
    const onSignal = (signal: NodeJS.Signals): void => stop(signal);
    const timer = setTimeout(() => stop('limit'), Math.min(Math.max(options.timeoutMs ?? GIT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS));
    process.on('exit', kill);
    for (const signal of END_SIGNALS) process.on(signal, onSignal);

    child.stdout?.on('data', (part: Buffer) => {
      size += part.length;
      if (size <= (options.maxBuffer ?? MAX_OUTPUT)) parts.push(part);
      else if (!stopped) stop('output');
    });
    // Git can end without reading its input
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input ?? '');
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (!stopped) settle(code);
    });
    child.on('exit', (code) => {
      if (stopped) return;
      // What is left of the group is not ours to end
      clearTimeout(timer);
      process.removeListener('exit', kill);
      drain = setTimeout(() => settle(code), DRAIN_MS);
    });
  });
}

/** What git prints, without the line break at its end, or null when it fails or takes too long */
async function git(cwd: string, args: string[], options?: GitOptions): Promise<string | null> {
  const { code, output } = await runGit(cwd, args, options);
  return code === 0 ? withoutLastBreak(output.toString('utf-8')) : null;
}

function withoutLastBreak(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/** Where a save on the code host stands to the one here: none there, this one, one that this one continues, or any other */
type OnRemote = 'none' | 'same' | 'behind' | 'ahead';
/** Where the record here stands to the last save here */
type OnDisk = 'continues' | 'behind' | 'differs';

/** The content of a summary file, or undefined when there is none */
function readSummaryFile(file: string): Buffer | undefined {
  if (!statusOf(file)) return undefined;
  const fd = openPlain(file, fs.constants.O_RDONLY);
  try {
    if (fs.fstatSync(fd).size > MAX_FILE_BYTES) throw new Error('The file is too large');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Where an event log stands to the one in a save. Line breaks are compared as `\n`, and one at
 * the end that only one of them has does not count: a checkout or an editor can change them.
 */
function compareLogs(here: string, saved: string): OnDisk {
  const plain = (log: string): string => withoutLastBreak(log.replace(/\r\n/g, '\n'));
  const [ours, theirs] = [plain(here), plain(saved)];
  if (theirs === '' || ours === theirs || ours.startsWith(`${theirs}\n`)) return 'continues';
  return theirs.startsWith(ours) ? 'behind' : 'differs';
}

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
  /**
   * The repository's folder that all its worktrees share, by its real path. A step can remove
   * the worktree it works in, so what writes objects and moves the ref names this folder
   */
  private commonDir?: string;
  /** The git folder of the working directory's own worktree, by which it is known to be still there */
  private gitDir?: string;
  /** The last save, as it was read at the start or written since. Null when there is none */
  private tip: string | null = null;
  private tipRead = false;
  /** Head commit of the work when it was last seen */
  private head: string | null = null;
  /** The plan, as it was last saved */
  private plan?: Buffer;
  private written = false;
  private onHost = false;
  /** Whether the remote did not answer in time since the last save was begun */
  private timedOut = false;
  /** Why the remote could not be asked at the start */
  private notAsked?: RunPushReason;
  private isRefused = false;
  /** What the last warning was about. Empty once a save succeeded */
  private warnedOf = '';
  private aliveTimer?: NodeJS.Timeout;
  private ended = false;
  private warningCallback?: OnWarning;

  constructor(
    private readonly runState: RunStateStore,
    private readonly options: RunSaverOptions
  ) {}

  /**
   * Take the run for this runner, before its record is changed. Nothing is written but the
   * liveness file.
   * @returns Why the run may not start here, if so: it has a runner, or a newer record
   */
  async claim(): Promise<RunNotStartedError | undefined> {
    const { runId } = this.runState;
    if (this.runState.state.error_code === 'other_runner') return copyRefused(runId);
    try {
      await this.findRepository();
    } catch {
      // The first save tries again, and warns
      return undefined;
    }
    const other = await this.holdAlive();
    if (other) {
      return new RunNotStartedError(runId, 'runner_alive',
        `another runner on this machine works on it, process ${other.pid}. If that process is no runner, delete ${this.aliveFile()}`);
    }
    // Another runner can have ended between the load of the record and now
    if (!this.runState.isOnDisk()) {
      return new RunNotStartedError(runId, 'record_changed', 'the record was changed while this command started. Look at the run, and resume it if it is not complete');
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
      const onDisk = await this.compareWithTip();
      if (onDisk !== 'continues') return this.notTheLast(onDisk);
    } catch (error) {
      // Nothing is known of the save here. The first save tries again, and warns
      this.tipRead = false;
      broken = error instanceof NotSaved && error.refIsBroken;
      if (!broken) return undefined;
    }
    if (this.options.mode === 'local') return undefined;
    const answer = await this.ask(Date.now() + Math.min(this.pushLimit, ASK_TIMEOUT_MS));
    if (typeof answer === 'object') this.notAsked = answer.reason;
    else if (answer === 'ahead') {
      const fetch = `git fetch ${RUN_SAVE_REMOTE} ${this.ref}:${this.ref}`;
      let why = `the remote ${RUN_SAVE_REMOTE} has a save of it that is not among the saves here. Resume it where it ran last, or get that save with \`${fetch}\``;
      if (broken) {
        why = `the remote ${RUN_SAVE_REMOTE} has a save of it, and the ref here, ${this.ref}, cannot be used. `
          + `Delete it, with \`git update-ref --no-deref -d\` or as a file in the git folder, get the save with \`${fetch}\`, and resume the run`;
      } else if (this.tip === null) {
        why = `the remote ${RUN_SAVE_REMOTE} has a save of it, and there is none here. Get it with \`${fetch}\`, and resume the run`;
      }
      return new RunNotStartedError(runId, 'remote_ahead', why);
    }
    return undefined;
  }

  /** The error for a record here that the last save here does not belong to */
  private notTheLast(onDisk: 'behind' | 'differs'): RunNotStartedError {
    const { runId, statePath, eventsPath } = this.runState;
    if (onDisk === 'differs') {
      return new RunNotStartedError(runId, 'copy_differs',
        `its event log here and the one in its last save, ${this.ref}, went on in different ways. Resume it where it ran last`);
    }
    const planDir = path.dirname(statePath);
    const files = [statePath, eventsPath].map((file) => path.relative(planDir, file).split(path.sep).join('/'));
    return new RunNotStartedError(runId, 'copy_behind',
      `it is older than the last save of the run, which holds the whole record. Put ${files.join(' and ')} from that save into ${planDir}, `
      + `each with \`git show ${this.ref}:<file>\`, and resume the run`);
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
    this.timedOut = false;
    this.refreshAlive();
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
      if (!this.timedOut) await (this.written ? this.push() : this.save());
      if (!this.onHost && !this.refused) return 'save_required';
    }
    return this.isRefused ? 'other_runner' : undefined;
  }

  /** The runner stops, or its run ended in an error: it is not alive any more */
  end(): void {
    this.ended = true;
    clearInterval(this.aliveTimer);
    try {
      const file = this.aliveFile();
      // A second runner of the run can have put its own there
      if (file && this.isOwn(file)) fs.rmSync(file, { force: true });
    } catch {
      // Its process ID says the same once this process has ended
    }
  }

  // ── The ref ────────────────────────────────────────────────────────

  private get ref(): string {
    return `${RUN_REF_PREFIX}${this.runState.runId}`;
  }

  /** Find the repository that the steps work in. @throws NotSaved */
  private async findRepository(): Promise<void> {
    if (this.commonDir !== undefined) return;
    const run = parseRunId(this.runState.runId);
    if (!run || !PLAN_ID_PATTERN.test(run.planId)) throw new NotSaved('run_id_form');
    const cwd = this.options.workingDirectory;
    const commonDir = await git(cwd, ['rev-parse', '--git-common-dir']);
    // Not asked when the first answer took too long
    const gitDir = commonDir && await git(cwd, ['rev-parse', '--absolute-git-dir']);
    if (!commonDir || !gitDir) throw new NotSaved('no_repository');
    this.gitDir = gitDir;
    // The first step can remove the worktree
    this.head = await this.readHead();
    this.commonDir = fs.realpathSync(path.resolve(cwd, commonDir));
  }

  /** The head commit of the work, or null when there is none */
  private async readHead(): Promise<string | null> {
    const head = await git(this.options.workingDirectory, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    return head !== null && FACT_FORMS.commit.test(head) ? head : null;
  }

  /** As `runGit`, in the repository itself and not in a worktree of it */
  private runInRepo(args: string[], options?: GitOptions): Promise<GitAnswer> {
    const folder = this.commonDir ?? '';
    return runGit(folder, ['--git-dir', folder, ...args], options);
  }

  /** For what a save cannot do without: what git prints. @throws NotSaved */
  private async need(args: string[], options?: GitOptions): Promise<string> {
    return withoutLastBreak((await this.needBytes(args, options)).toString('utf-8'));
  }

  private async needBytes(args: string[], options?: GitOptions): Promise<Buffer> {
    const { code, output } = await this.runInRepo(args, options);
    if (code !== 0) throw new NotSaved('git_failed');
    return output;
  }

  /**
   * Whether the working directory is still in the worktree it was in. A folder above one
   * that was removed can be in another worktree, or in another repository
   */
  private async worktreeStays(): Promise<boolean> {
    return await git(this.options.workingDirectory, ['rev-parse', '--absolute-git-dir']) === this.gitDir;
  }

  /** Read the save that the run's ref names, from which alone this runner moves it. @throws NotSaved */
  private async readTip(): Promise<void> {
    this.tip = null;
    this.tip = await this.readRef();
    this.tipRead = true;
  }

  /**
   * The save that the run's ref names, or null when there is none.
   * @throws NotSaved when it stands for another ref, such as a branch, which a save would
   *   move, when it names no commit, and when git does not say
   */
  private async readRef(): Promise<string | null> {
    // Its exit code is 1 for a ref that is none of these, and for one that is missing
    const link = await this.runInRepo(['symbolic-ref', '-q', this.ref]);
    if (link.code === 0) throw new NotSaved('ref_not_usable', true);
    if (link.code !== 1) throw new NotSaved('git_failed', link.code !== null);
    const named = await this.runInRepo(['rev-parse', '-q', '--verify', this.ref]);
    if (named.code === 1) return null;
    const id = named.output.toString('utf-8').trim();
    const commit = await this.runInRepo(['rev-parse', '-q', '--verify', `${this.ref}^{commit}`]);
    if (named.code !== 0 || commit.code === null) throw new NotSaved('git_failed');
    if (commit.code !== 0 || commit.output.toString('utf-8').trim() !== id) throw new NotSaved('ref_not_usable', true);
    return id;
  }

  /**
   * Whether the record here is the one to go on from: its log goes on from the log in the last
   * save, and its state is not older than the one there.
   * @throws NotSaved when one of them cannot be read
   */
  private async compareWithTip(): Promise<OnDisk> {
    if (this.tip === null) return 'continues';
    const { statePath, eventsPath } = this.runState;
    const planDir = path.dirname(statePath);
    const listed = (await this.need(['ls-tree', '-r', '-z', this.tip])).split('\0').map((line) => line.split('\t'));
    const saved = async (file: string): Promise<string | undefined> => {
      const name = path.relative(planDir, file).split(path.sep).join('/');
      const entry = listed.find(([, each]) => each === name)?.[0];
      if (entry === undefined) return undefined;
      return (await this.needBytes(['cat-file', 'blob', entry.split(' ')[2]], { maxBuffer: MAX_FILE_BYTES })).toString('utf-8');
    };
    let here: string;
    try {
      const folder = path.dirname(eventsPath);
      here = statusOf(folder) ? readSummaryFile(path.join(fs.realpathSync(folder), path.basename(eventsPath)))?.toString('utf-8') ?? '' : '';
    } catch {
      throw new NotSaved('summary_not_readable');
    }
    const log = compareLogs(here, await saved(eventsPath) ?? '');
    if (log !== 'continues') return log;
    const then = Date.parse(updatedAt(await saved(statePath)));
    return Date.parse(this.runState.state.updated_at) < then ? 'behind' : 'continues';
  }

  /** Write one save, and move the ref to it. @throws NotSaved */
  private async write(): Promise<void> {
    await this.findRepository();
    if (!this.aliveTimer) await this.holdAlive();
    if (!this.tipRead) {
      // It could not be read when the run started. Whose the save there is cannot be told any
      // more, so it stays as it is, and this run does not count as one that another runner has
      await this.readTip();
      if (await this.compareWithTip() !== 'continues') {
        this.tipRead = false;
        throw new NotSaved('ref_not_usable');
      }
    }
    const stays = await this.worktreeStays();
    if (stays) this.head = await this.readHead();
    const { head } = this;
    const { files, updatedAt } = this.summary({ commit: head, unsaved: stays ? await this.countUnsaved() : null });

    const blob = (content: Buffer): Promise<string> => this.need(['hash-object', '-w', '--stdin'], { input: content });
    const tree = (entries: string[]): Promise<string> => this.need(['mktree', '-z'], { input: entries.join('') });
    const entries = [treeEntry('blob', await blob(files.state.content), files.state.name)];
    if (files.plan) entries.push(treeEntry('blob', await blob(files.plan), 'plan.json'));
    if (files.events) entries.push(treeEntry('tree', await tree([treeEntry('blob', await blob(files.events), 'events.jsonl')]), files.suffix));

    const date = `@${Math.max(0, Math.floor(updatedAt / 1000) || 0)} +0000`;
    const env = {
      GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email, GIT_COMMITTER_DATE: date,
    };
    const message = `run ${this.runState.runId}, event ${highestEventId(files.events?.toString('utf-8') ?? '')}`;
    const parents = [this.tip, head].flatMap((parent) => (parent === null ? [] : ['-p', parent]));
    const commit = await this.need(['commit-tree', await tree(entries), ...parents, '-m', message], { env });

    const move = async (from: string | null): Promise<boolean> =>
      (await this.runInRepo(['update-ref', '--no-deref', this.ref, commit, from ?? '0'.repeat(commit.length)], { env })).code === 0;
    const isMoved = await move(this.tip);
    // A hook can keep git until the limit after the ref has moved
    const now = isMoved ? commit : await this.readRef();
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
    const place = await this.place();
    // Without the remote, git would take the name for a folder
    if (await git(place.cwd, [...place.args, 'remote', 'get-url', RUN_SAVE_REMOTE]) === null) return 'no_remote';
    // Settings of the project that are for its own pushes, and that a push of one ref fails with.
    // Its pre-push hook runs as for any other, and what it prints is not read
    const pushed = await this.network(place, [
      '-c', `remote.${RUN_SAVE_REMOTE}.mirror=false`, '-c', 'push.pushOption=',
      'push', '--quiet', '--no-signed', '--no-follow-tags', '--recurse-submodules=no', RUN_SAVE_REMOTE, `${this.tip ?? ''}:${this.ref}`,
    ], deadline, false);
    if (pushed.code === 0) return undefined;
    if (pushed.timedOut) return 'push_timeout';
    // Why it failed is for the code host to say, and not for a hook
    const answer = await this.ask(deadline);
    if (typeof answer === 'object') return answer.reason;
    if (answer === 'same') return undefined;
    if (answer === 'ahead') this.refuse();
    return 'push_refused';
  }

  /**
   * Ask the remote which save of the run it has. A remote can have several addresses that a
   * push goes to, and then one that is ahead counts, and after that one that does not answer.
   */
  private async ask(deadline: number): Promise<OnRemote | { reason: RunPushReason }> {
    const place = await this.place();
    const addresses = await git(place.cwd, [...place.args, 'remote', 'get-url', '--push', '--all', RUN_SAVE_REMOTE]);
    if (!addresses) return { reason: 'no_remote' };
    const fetched = await git(place.cwd, [...place.args, 'remote', 'get-url', RUN_SAVE_REMOTE]);
    let worst: OnRemote | { reason: RunPushReason } = 'same';
    for (const address of addresses.split('\n')) {
      // By its name, the remote's own settings count
      const answer = await this.network(place, ['ls-remote', '--', address === fetched ? RUN_SAVE_REMOTE : address, this.ref], deadline, true);
      if (answer.code !== 0) {
        worst = { reason: answer.timedOut ? 'push_timeout' : 'push_failed' };
        continue;
      }
      const line = answer.output.toString('utf-8').split('\n').find((each) => each.split('\t')[1] === this.ref);
      const there = await this.compareWithRemote(line?.split('\t')[0]);
      if (there === 'ahead') return there;
      if (there === undefined) worst = { reason: 'push_failed' };
      else if (there !== 'same' && typeof worst === 'string') worst = there;
    }
    return worst;
  }

  /** @returns Undefined when git does not say. Only what it does say can make the run another runner's */
  private async compareWithRemote(there: string | undefined): Promise<OnRemote | undefined> {
    if (there === undefined) return 'none';
    if (there === this.tip) return 'same';
    if (!FACT_FORMS.commit.test(there)) return undefined;
    if (this.tip === null) return 'ahead';
    const isHere = await this.runInRepo(['cat-file', '-e', there]);
    if (isHere.code === 1) return 'ahead';
    if (isHere.code !== 0) return undefined;
    const isOlder = await this.runInRepo(['merge-base', '--is-ancestor', there, this.tip]);
    if (isOlder.code === 0) return 'behind';
    return isOlder.code === 1 ? 'ahead' : undefined;
  }

  /**
   * Where git is called for what the remote and the project's hooks are: the worktree, which can
   * have settings of its own, or the main checkout when the worktree is gone.
   */
  private async place(): Promise<{ cwd: string; args: string[] }> {
    if (await this.worktreeStays()) return { cwd: this.options.workingDirectory, args: [] };
    const commonDir = this.commonDir ?? '';
    return { cwd: path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir, args: ['--git-dir', commonDir] };
  }

  /** A call that talks to the code host */
  private async network(place: { cwd: string; args: string[] }, args: string[], deadline: number, read: boolean): Promise<GitAnswer> {
    const timeoutMs = deadline - Date.now();
    const answer = timeoutMs > 0
      ? await runGit(place.cwd, [...place.args, ...args], { timeoutMs, read })
      : { code: null, timedOut: true, output: Buffer.alloc(0) };
    if (answer.timedOut) this.timedOut = true;
    return answer;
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

  // ── Liveness ───────────────────────────────────────────────────────

  /** In the folder that all worktrees share, where no commit step can stage it */
  private aliveFile(): string | undefined {
    return this.commonDir && path.join(this.commonDir, 'faber', 'runs', `${this.runState.runId}.alive`);
  }

  /**
   * Take the run's liveness file, and keep it up to date from then on. One that a dead process
   * left is taken over, and so is one that cannot be read or is from another machine. Only one
   * process at a time looks at the file and replaces it.
   * @returns The runner on this machine that has it and is alive
   */
  private async holdAlive(): Promise<{ pid: number } | undefined> {
    const file = this.aliveFile();
    if (!file) return undefined;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const release = await lock(`${file}.lock`);
      try {
        const pid = liveRunner(readAlive(file));
        if (pid !== undefined) return { pid };
        const temporary = this.writeAlive(file);
        try {
          fs.renameSync(temporary, file);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      } finally {
        release();
      }
    } catch {
      // The folder cannot be written, or a folder is in the file's place. The run goes on without
      // the file, and a reader then takes it for one that was interrupted
      const pid = liveRunner(readAlive(file));
      if (pid !== undefined) return { pid };
    }
    this.aliveTimer = setInterval(() => this.refreshAlive(), ALIVE_INTERVAL_MS);
    // It does not keep the process running
    this.aliveTimer.unref();
    return undefined;
  }

  /** @returns The path of a new file beside the liveness file that says what that should say now */
  private writeAlive(file: string): string {
    const temporary = `${file}.${process.pid}.tmp`;
    // Made new, so that nothing that is in its place is written to
    fs.rmSync(temporary, { force: true });
    fs.writeFileSync(temporary, `${JSON.stringify({ host: os.hostname(), pid: process.pid, updated_at: new Date().toISOString() })}\n`, { flag: 'wx' });
    return temporary;
  }

  /** Say again that this process works on the run. Another runner's file stays */
  private refreshAlive(): void {
    const file = this.aliveFile();
    if (!file || !this.aliveTimer || this.ended) return;
    try {
      const isThere = statusOf(file) !== undefined;
      // While it is there, no other runner takes it: this process is alive
      if (isThere && !this.isOwn(file)) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = this.writeAlive(file);
      try {
        if (isThere) fs.renameSync(temporary, file);
        else fs.copyFileSync(temporary, file, fs.constants.COPYFILE_EXCL);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } catch {
      // As when it cannot be made
    }
  }

  private isOwn(file: string): boolean {
    const { host, pid } = parseAlive(readAlive(file));
    return host === os.hostname() && pid === process.pid;
  }
}

/** The text of a liveness file, or undefined when it is none that can be read */
function readAlive(file: string): string | undefined {
  try {
    return readSummaryFile(file)?.toString('utf-8');
  } catch {
    return undefined;
  }
}

/** When a state file was last written, as it says itself. Empty when it does not */
function updatedAt(state: string | undefined): string {
  try {
    const { updated_at: time } = JSON.parse(state ?? '') as { updated_at?: unknown };
    return typeof time === 'string' ? time : '';
  } catch {
    return '';
  }
}

function parseAlive(text: string | undefined): { host?: unknown; pid?: unknown } {
  try {
    return (JSON.parse(text ?? '') ?? {}) as { host?: unknown; pid?: unknown };
  } catch {
    return {};
  }
}

/** The process that a liveness file names, when it is alive, on this machine and not this one */
function liveRunner(text: string | undefined): number | undefined {
  const { host, pid } = parseAlive(text);
  if (host !== os.hostname() || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    // It is there, and another user's
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined;
  }
}

/**
 * Wait until this process alone is in the part that the folder `name` stands for. One that stays
 * the same for longer than any process needs is of a process that was killed in it.
 * @returns What ends the part
 * @throws Error when the folder cannot be made
 */
async function lock(name: string): Promise<() => void> {
  const identity = (): string | undefined => {
    const status = statusOf(name);
    return status && `${status.dev} ${status.ino} ${status.mtimeMs}`;
  };
  let seen: string | undefined;
  let since = 0;
  for (;;) {
    try {
      fs.mkdirSync(name);
      const own = identity();
      return () => {
        try {
          if (identity() === own) fs.rmdirSync(name);
        } catch {
          // The next process waits until it is old
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const now = identity();
    if (now !== seen) {
      seen = now;
      since = performance.now();
    } else if (now !== undefined && performance.now() - since > LOCK_LIMIT_MS) {
      takeAway(name, now, identity);
      seen = undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 15));
  }
}

/** Remove an old lock, and not one that another process made in its place just now */
function takeAway(name: string, old: string, identity: () => string | undefined): void {
  const aside = `${name}.${process.pid}.old`;
  if (identity() !== old) return;
  try {
    fs.renameSync(name, aside);
  } catch (error) {
    // Another process was faster
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const status = fs.lstatSync(aside);
  if (`${status.dev} ${status.ino} ${status.mtimeMs}` === old) fs.rmSync(aside, { recursive: true, force: true });
  else fs.renameSync(aside, name);
}
