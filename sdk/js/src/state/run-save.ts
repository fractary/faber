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

import { spawn, spawnSync } from 'child_process';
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
  /** The run's newest save here holds events that this copy of the record lacks */
  | 'copy_behind'
  /** The code host has a save of the run that this repository's save does not continue */
  | 'remote_ahead';

/** Another runner has the run, so it was not started. No step ran, and its record is as it was */
export class RunNotStartedError extends Error {
  constructor(runId: string, readonly reason: RunNotStartedReason, why: string) {
    super(`Run ${runId} was not started, and its record here is unchanged: ${why}`);
    this.name = 'RunNotStartedError';
  }
}

/** The error for a copy of a record that a runner stopped on because another one continued the run */
export function copyRefused(runId: string): RunNotStartedError {
  return new RunNotStartedError(runId, 'copy_refused', 'another runner continued the run, and this copy of its record is not the one to go on from. Resume it where it ran last');
}

/** Without a code it is about another runner, which the run's own error says too */
type OnWarning = (message: string, code?: RunWarningCode, reason?: RunSaveReason | RunPushReason) => void;

/** Why a save was not written */
class NotSaved extends Error {
  constructor(readonly reason: RunSaveReason) {
    super(reason);
  }
}

/**
 * The environment of every call to git here. Nothing can ask a person a question: not
 * the terminal, and no program that is set for it. An empty GIT_ASKPASS also takes the
 * place of `core.askPass` and SSH_ASKPASS. Credential helpers and the SSH command stay.
 */
function saveEnvironment(): NodeJS.ProcessEnv {
  const env = {
    ...gitEnvironment(),
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0',
  };
  delete (env as NodeJS.ProcessEnv).SSH_ASKPASS;
  return env;
}

interface GitOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

/** What git prints, or null when it fails or takes too long */
function gitBytes(cwd: string, args: string[], options: GitOptions = {}): Buffer | null {
  const { status, stdout } = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: { ...saveEnvironment(), ...options.env },
    input: options.input ?? '',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: options.maxBuffer ?? MAX_OUTPUT,
  });
  return status === 0 ? stdout : null;
}

/** As `gitBytes`, as text without the line break at its end */
function git(cwd: string, args: string[], options?: GitOptions): string | null {
  return gitBytes(cwd, args, options)?.toString('utf-8').replace(/\r?\n$/, '') ?? null;
}

/** The ends of this process that a program in a group of its own does not notice */
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

interface NetworkAnswer {
  timedOut: boolean;
  ok: boolean;
  /** What git printed, when that was asked for */
  output: string;
}

/**
 * Run a call to git that talks to the code host, to its end or to the time limit. It is in a
 * group of processes of its own, so that nothing in it can ask at the terminal, and all of it
 * ends at the limit, and when this process ends. Its end is the exit of git: a hook can leave a
 * program running that holds the output open.
 */
function runNetwork(cwd: string, args: string[], timeoutMs: number, readOutput: boolean): Promise<NetworkAnswer> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: saveEnvironment(), stdio: ['ignore', readOutput ? 'pipe' : 'ignore', 'ignore'], detached: true });
    let output = '';
    let drain: NodeJS.Timeout | undefined;
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const onSignal = (signal: NodeJS.Signals): void => {
      kill();
      stopListening();
      // Having a listener took the signal's own effect away. Another listener decides for itself
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const stopListening = (): void => {
      process.removeListener('exit', kill);
      for (const signal of END_SIGNALS) process.removeListener(signal, onSignal);
    };
    const end = (answer: Omit<NetworkAnswer, 'output'>): void => {
      clearTimeout(timer);
      clearTimeout(drain);
      stopListening();
      child.stdout?.destroy();
      resolve({ ...answer, output });
    };
    const timer = setTimeout(() => {
      kill();
      child.unref();
      end({ timedOut: true, ok: false });
    }, Math.min(Math.max(timeoutMs, 1), MAX_TIMEOUT_MS));
    process.on('exit', kill);
    for (const signal of END_SIGNALS) process.on(signal, onSignal);

    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (text: string) => {
      if (output.length < MAX_OUTPUT) output += text;
    });
    child.on('error', () => end({ timedOut: false, ok: false }));
    child.on('close', (code) => end({ timedOut: false, ok: code === 0 }));
    child.on('exit', (code) => {
      // The group has ended, or what is left of it is not ours to end
      clearTimeout(timer);
      stopListening();
      drain = setTimeout(() => end({ timedOut: false, ok: code === 0 }), DRAIN_MS);
    });
  });
}

/** Where a save on the code host stands to the one here: none there, this one, one that this one continues, or any other */
type OnRemote = 'none' | 'same' | 'behind' | 'ahead';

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

/** Whether a file begins with these bytes. One that is missing or cannot be read has none */
function beginsWith(file: string, start: Buffer): boolean {
  if (start.length === 0) return true;
  let fd: number | undefined;
  try {
    fd = openPlain(path.join(fs.realpathSync(path.dirname(file)), path.basename(file)), fs.constants.O_RDONLY);
    const found = Buffer.alloc(start.length);
    let length = 0;
    for (let read = -1; length < found.length && read !== 0; length += read) read = fs.readSync(fd, found, length, found.length - length, length);
    return length === found.length && found.equals(start);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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
   * @returns Why the run may not start here, if so: another runner has it
   */
  async claim(): Promise<RunNotStartedError | undefined> {
    const { runId } = this.runState;
    if (this.runState.state.error_code === 'other_runner') return copyRefused(runId);
    try {
      this.findRepository();
    } catch {
      // The first save tries again, and warns
      return undefined;
    }
    const pid = this.holdAlive();
    if (pid !== undefined) {
      return new RunNotStartedError(runId, 'runner_alive',
        `another runner on this machine works on it, process ${pid}. If that process is no runner, delete ${this.aliveFile()}`);
    }
    // Another runner can have ended between the load of the record and now
    if (!this.runState.isOnDisk()) {
      return new RunNotStartedError(runId, 'record_changed', 'another runner changed the record while this command started. Look at the run, and resume it if it is not complete');
    }
    try {
      // Now, because the first step can remove the folder it is in
      this.plan = readSummaryFile(path.join(fs.realpathSync(path.dirname(this.runState.statePath)), 'plan.json'));
    } catch {
      // The first save tries again, and warns
    }
    try {
      this.readTip();
    } catch {
      return undefined;
    }
    if (!this.continuesTip()) {
      return new RunNotStartedError(runId, 'copy_behind',
        `its newest save, ${this.ref}, is not one that this copy of its record continues: another runner went on with it. Resume it where it ran last`);
    }
    if (this.options.mode === 'local') return undefined;
    const answer = await this.ask(Date.now() + Math.min(this.pushLimit, ASK_TIMEOUT_MS));
    if (typeof answer === 'object') this.notAsked = answer.reason;
    else if (answer === 'ahead') {
      return new RunNotStartedError(runId, 'remote_ahead',
        `the remote ${RUN_SAVE_REMOTE} has a save of it that is not among the saves here, so another runner has it. Resume it where it ran last`);
    }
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
    this.timedOut = false;
    this.refreshAlive();
    try {
      this.write();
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
  private findRepository(): void {
    if (this.commonDir !== undefined) return;
    const run = parseRunId(this.runState.runId);
    if (!run || !PLAN_ID_PATTERN.test(run.planId)) throw new NotSaved('run_id_form');
    const cwd = this.options.workingDirectory;
    const commonDir = git(cwd, ['rev-parse', '--git-common-dir']);
    // Not asked when the first answer took too long
    const gitDir = commonDir && git(cwd, ['rev-parse', '--absolute-git-dir']);
    if (!commonDir || !gitDir) throw new NotSaved('no_repository');
    this.gitDir = gitDir;
    this.commonDir = fs.realpathSync(path.resolve(cwd, commonDir));
    // The first step can remove the worktree
    this.head = this.readHead();
  }

  /** The head commit of the work, or null when there is none */
  private readHead(): string | null {
    const head = git(this.options.workingDirectory, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    return head !== null && FACT_FORMS.commit.test(head) ? head : null;
  }

  /** As `git`, in the repository itself and not in a worktree of it */
  private repo(args: string[], options?: GitOptions): string | null {
    const folder = this.commonDir ?? '';
    return git(folder, ['--git-dir', folder, ...args], options);
  }

  /** As `repo`, for what a save cannot do without. @throws NotSaved */
  private need(args: string[], options?: GitOptions): string {
    const printed = this.repo(args, options);
    if (printed === null) throw new NotSaved('git_failed');
    return printed;
  }

  /**
   * Whether the working directory is still in the worktree it was in. A folder above one
   * that was removed can be in another worktree, or in another repository
   */
  private worktreeStays(): boolean {
    return git(this.options.workingDirectory, ['rev-parse', '--absolute-git-dir']) === this.gitDir;
  }

  /** Read the save that the run's ref names, from which alone this runner moves it. @throws NotSaved */
  private readTip(): void {
    this.tip = this.readRef();
    this.tipRead = true;
  }

  /**
   * The save that the run's ref names, or null when there is none, or git cannot read it.
   * @throws NotSaved when it stands for another ref, such as a branch, which a save would
   *   move, or names no commit
   */
  private readRef(): string | null {
    if (this.repo(['symbolic-ref', '-q', this.ref]) !== null) throw new NotSaved('ref_not_usable');
    const id = this.repo(['rev-parse', '-q', '--verify', this.ref]);
    if (id !== null && this.repo(['rev-parse', '-q', '--verify', `${this.ref}^{commit}`]) !== id) throw new NotSaved('ref_not_usable');
    return id;
  }

  /** Whether this copy of the record goes on from the last save: its event log begins with the one in the save */
  private continuesTip(): boolean {
    if (this.tip === null) return true;
    const log = this.runState.eventsPath;
    const saved = this.repo(['rev-parse', '-q', '--verify', `${this.tip}:${path.basename(path.dirname(log))}/${path.basename(log)}`]);
    if (saved === null) return true;
    const folder = this.commonDir ?? '';
    const bytes = gitBytes(folder, ['--git-dir', folder, 'cat-file', 'blob', saved], { maxBuffer: MAX_FILE_BYTES + 1 });
    return bytes !== null && beginsWith(log, bytes);
  }

  /** Write one save, and move the ref to it. @throws NotSaved */
  private write(): void {
    this.findRepository();
    if (!this.aliveTimer) this.holdAlive();
    if (!this.tipRead) {
      this.readTip();
      // It could not be read when the run started
      if (!this.continuesTip()) {
        this.refuse();
        throw new NotSaved('git_failed');
      }
    }
    const stays = this.worktreeStays();
    if (stays) this.head = this.readHead();
    const { head } = this;
    const { files, updatedAt } = this.summary({ commit: head, unsaved: stays ? this.countUnsaved() : null });

    const blob = (content: Buffer): string => this.need(['hash-object', '-w', '--stdin'], { input: content });
    const tree = (entries: string[]): string => this.need(['mktree', '-z'], { input: entries.join('') });
    const entries = [treeEntry('blob', blob(files.state.content), files.state.name)];
    if (files.plan) entries.push(treeEntry('blob', blob(files.plan), 'plan.json'));
    if (files.events) entries.push(treeEntry('tree', tree([treeEntry('blob', blob(files.events), 'events.jsonl')]), files.suffix));

    const date = `@${Math.max(0, Math.floor(updatedAt / 1000) || 0)} +0000`;
    const env = {
      GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email, GIT_COMMITTER_DATE: date,
    };
    const message = `run ${this.runState.runId}, event ${highestEventId(files.events?.toString('utf-8') ?? '')}`;
    const parents = [this.tip, head].flatMap((parent) => (parent === null ? [] : ['-p', parent]));
    const commit = this.need(['commit-tree', tree(entries), ...parents, '-m', message], { env });

    const move = (from: string | null): boolean =>
      this.repo(['update-ref', '--no-deref', this.ref, commit, from ?? '0'.repeat(commit.length)], { env }) !== null;
    if (!move(this.tip)) {
      const now = this.readRef();
      if (now !== null && now !== this.tip) {
        this.refuse();
        throw new NotSaved('git_failed');
      }
      // Someone deleted the ref. This save still has those before it as its parents
      if (now !== null || this.tip === null || !move(null)) throw new NotSaved('git_failed');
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
  private countUnsaved(): number | null {
    try {
      const cwd = this.options.workingDirectory;
      const top = git(cwd, ['rev-parse', '--show-toplevel']);
      if (!top) return null;
      const planDir = fs.realpathSync(path.dirname(this.runState.statePath));
      const own = [path.join(planDir, 'plan.json'), path.join(planDir, path.basename(this.runState.statePath)),
        path.join(planDir, path.basename(path.dirname(this.runState.eventsPath)))]
        .map((file) => path.relative(fs.realpathSync(top), file).split(path.sep).join('/'))
        .filter((file) => !path.isAbsolute(file) && file.split('/')[0] !== '..');
      const changed = git(cwd, [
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
    try {
      // Without the remote, git would take the name for a folder
      if (this.repo(['remote', 'get-url', RUN_SAVE_REMOTE]) === null) return 'no_remote';
      // Settings of the project that are for its own pushes, and that a push of one ref fails with.
      // Its pre-push hook runs as for any other, and what it prints is not read
      const pushed = await this.network([
        '-c', `remote.${RUN_SAVE_REMOTE}.mirror=false`, '-c', 'push.pushOption=',
        'push', '--quiet', '--no-signed', '--no-follow-tags', '--recurse-submodules=no', RUN_SAVE_REMOTE, `${this.tip ?? ''}:${this.ref}`,
      ], deadline, false);
      if (pushed.ok) return undefined;
      if (pushed.timedOut) return 'push_timeout';
      // Why it failed is for the code host to say, and not for a hook
      const answer = await this.ask(deadline);
      if (typeof answer === 'object') return answer.reason;
      if (answer === 'same') return undefined;
      if (answer === 'ahead') this.refuse();
      return 'push_refused';
    } catch {
      return 'push_failed';
    }
  }

  /**
   * Ask the remote which save of the run it has. A remote can have several addresses that a
   * push goes to, and then one that is ahead counts, and after that one that does not answer.
   */
  private async ask(deadline: number): Promise<OnRemote | { reason: RunPushReason }> {
    const addresses = this.repo(['remote', 'get-url', '--push', '--all', RUN_SAVE_REMOTE]);
    if (!addresses) return { reason: 'no_remote' };
    const fetched = this.repo(['remote', 'get-url', RUN_SAVE_REMOTE]);
    let worst: OnRemote | { reason: RunPushReason } = 'same';
    for (const address of addresses.split('\n')) {
      // By its name, the remote's own settings count
      const answer = await this.network(['ls-remote', '--', address === fetched ? RUN_SAVE_REMOTE : address, this.ref], deadline, true);
      if (!answer.ok) {
        worst = { reason: answer.timedOut ? 'push_timeout' : 'push_failed' };
        continue;
      }
      const line = answer.output.split('\n').find((each) => each.split('\t')[1] === this.ref);
      const there = this.compare(line?.split('\t')[0]);
      if (there === 'ahead') return there;
      if (there !== 'same' && typeof worst === 'string') worst = there;
    }
    return worst;
  }

  private compare(there: string | undefined): OnRemote {
    if (there === undefined) return 'none';
    if (there === this.tip) return 'same';
    // It fails too for a save that is not here
    const isOlder = this.tip !== null && FACT_FORMS.commit.test(there) && this.repo(['merge-base', '--is-ancestor', there, this.tip]) !== null;
    return isOlder ? 'behind' : 'ahead';
  }

  /**
   * A call that talks to the code host. It works in the worktree, where the project's hooks
   * expect to be, or in the main checkout when the worktree is gone.
   */
  private async network(args: string[], deadline: number, readOutput: boolean): Promise<NetworkAnswer> {
    const left = deadline - Date.now();
    let answer: NetworkAnswer = { timedOut: true, ok: false, output: '' };
    if (left > 0 && this.worktreeStays()) {
      answer = await runNetwork(this.options.workingDirectory, args, left, readOutput);
    } else if (left > 0) {
      const commonDir = this.commonDir ?? '';
      const folder = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
      answer = await runNetwork(folder, ['--git-dir', commonDir, ...args], left, readOutput);
    }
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
   * left is taken over, and so is one that cannot be read or is from another machine.
   * @returns The process ID of a runner on this machine that has it and is alive
   */
  private holdAlive(): number | undefined {
    const file = this.aliveFile();
    if (!file) return undefined;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      for (let attempt = 0; attempt < 5 && !this.makeAlive(file); attempt++) {
        const seen = readAlive(file);
        const other = seen && liveRunner(seen);
        if (other) return other;
        takeAway(file, seen);
      }
    } catch {
      // The run goes on without the file. A reader then takes it for one that was interrupted
    }
    this.aliveTimer = setInterval(() => this.refreshAlive(), ALIVE_INTERVAL_MS);
    // It does not keep the process running
    this.aliveTimer.unref();
    return undefined;
  }

  /** Make the liveness file, whole from its first moment. @returns Whether there was none */
  private makeAlive(file: string): boolean {
    const temporary = this.writeAlive(file);
    try {
      fs.linkSync(temporary, file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      // A file system without links
      if (statusOf(file)) return false;
      fs.copyFileSync(temporary, file, fs.constants.COPYFILE_EXCL);
      return true;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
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
      if (statusOf(file) && !this.isOwn(file)) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = this.writeAlive(file);
      try {
        fs.renameSync(temporary, file);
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

function parseAlive(text: string | undefined): { host?: unknown; pid?: unknown } {
  try {
    return (JSON.parse(text ?? '') ?? {}) as { host?: unknown; pid?: unknown };
  } catch {
    return {};
  }
}

/** The process that a liveness file names, when it is alive, on this machine and not this one */
function liveRunner(text: string): number | undefined {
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

/** Remove the liveness file that was read, and not one that another runner made meanwhile. @throws Error for a folder */
function takeAway(file: string, seen: string | undefined): void {
  const status = statusOf(file);
  if (!status) return;
  if (status.isDirectory()) throw new Error('A folder is in the place of the liveness file');
  const aside = `${file}.${process.pid}.old`;
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    // Another runner was faster
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    if (readAlive(aside) !== seen) fs.linkSync(aside, file);
  } finally {
    fs.rmSync(aside, { force: true });
  }
}
