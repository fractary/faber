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
 * nothing that git printed reaches the record. When another runner has saved the
 * run meanwhile, this one is refused and saves no more: the executor stops the run.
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
/** Longest that a timer can wait */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Largest summary file that is saved */
const MAX_FILE_BYTES = 16 * 1024 * 1024;
/** Most that git may print about the paths that changed */
const MAX_STATUS_BYTES = 16 * 1024 * 1024;
/** Most of a push's answer that is read */
const MAX_PUSH_OUTPUT = 1024 * 1024;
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
  push_refused: 'the code host refused it',
  push_failed: 'git could not push it: the code host cannot be reached, the sign-in failed, or a hook stopped it',
  push_timeout: 'the push took too long',
};

export interface RunSaverOptions {
  mode: RunSaveMode;
  /** Directory the run's steps work in. Its repository gets the ref */
  workingDirectory: string;
  /** Longest that one push may take, in milliseconds (default 120000) */
  pushTimeoutMs?: number;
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
 * The environment of every call to git here. No prompt can hold the run, and git's words
 * are not translated, without a change to the character set that a hook gets.
 */
function saveEnvironment(): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0', LANGUAGE: 'en' };
}

/** What git prints, without the line break at its end, or null when it fails or takes too long */
function git(cwd: string, args: string[], options: { input?: string | Buffer; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {}): string | null {
  const { status, stdout } = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: { ...saveEnvironment(), ...options.env },
    encoding: 'utf-8',
    input: options.input ?? '',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? MAX_PUSH_OUTPUT,
  });
  return status === 0 ? stdout.replace(/\r?\n$/, '') : null;
}

/** As `git`, for what a save cannot do without */
function need(cwd: string, args: string[], options?: Parameters<typeof git>[2]): string {
  const printed = git(cwd, args, options);
  if (printed === null) throw new NotSaved('git_failed');
  return printed;
}

/** What came of a push: its exit, and what it said of the ref */
type PushAnswer = { timedOut: true } | { timedOut: false; ok: boolean; output: string };

/**
 * Run a push to its end or to the time limit. It is in a group of processes of its own:
 * at the limit the program that talks to the code host ends with it, and neither can ask
 * a question at the terminal.
 */
function runPush(cwd: string, args: string[], timeoutMs: number): Promise<PushAnswer> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: saveEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    let output = '';
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.unref();
      resolve({ timedOut: true });
    }, timeoutMs);
    const end = (ok: boolean): void => {
      clearTimeout(timer);
      resolve({ timedOut: false, ok, output });
    };
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (text: string) => {
      if (output.length < MAX_PUSH_OUTPUT) output += text;
    });
    child.on('error', () => end(false));
    child.on('close', (code) => end(code === 0));
  });
}

/**
 * What the lines of `git push --porcelain` say of a ref that was not updated. Git marks
 * such a line with `!`. Its own refusal, before it sends anything, is `[rejected]` with a
 * fixed word for why, and that of the other side is `[remote rejected]`.
 */
function refusalOf(output: string, ref: string): 'behind' | 'refused' | undefined {
  let refusal: 'behind' | 'refused' | undefined;
  for (const line of output.split('\n')) {
    const [flag, refs, summary = ''] = line.split('\t');
    if (flag !== '!' || !refs?.endsWith(`:${ref}`)) continue;
    // A remote can have several addresses, each with a line
    if (/^\[rejected\] \((non-fast-forward|fetch first)\)/.test(summary)) return 'behind';
    refusal = 'refused';
  }
  return refusal;
}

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

/** One entry of a git tree, as `git mktree -z` reads it */
function treeEntry(kind: 'blob' | 'tree', id: string, name: string): string {
  return `${kind === 'blob' ? '100644' : '040000'} ${kind} ${id}\t${name}\0`;
}

/**
 * Writes and pushes the saves of one run, and keeps its liveness file while the
 * runner works. Make it when the run starts: the run's ref may then move only
 * from the save it names at that moment.
 */
export class RunSaver {
  /** The repository's folder that all its worktrees share. Unknown until the repository is found */
  private commonDir?: string;
  /** The last save, as it was read at the start or written since. Null when there is none */
  private tip: string | null = null;
  private written = false;
  private onHost = false;
  private isRefused = false;
  /** What the last warning was about. Empty once a save succeeded */
  private warnedOf = '';
  private aliveTimer?: NodeJS.Timeout;
  private ended = false;
  private warningCallback?: OnWarning;

  constructor(
    private readonly runState: RunStateStore,
    private readonly options: RunSaverOptions
  ) {
    try {
      this.open();
    } catch {
      // The first save tries again, and warns
    }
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
   * tried once more.
   * @returns Why it may not, if so
   */
  async whyNotStart(): Promise<RunSaveErrorCode | undefined> {
    if (!this.isRefused && this.options.mode === 'required' && !this.onHost) {
      await (this.written ? this.push() : this.save());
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

  /** Find the repository, and read the run's ref in it. @throws NotSaved */
  private open(): void {
    if (this.commonDir !== undefined) return;
    const run = parseRunId(this.runState.runId);
    if (!run || !PLAN_ID_PATTERN.test(run.planId)) throw new NotSaved('run_id_form');
    const cwd = this.options.workingDirectory;
    const commonDir = git(cwd, ['rev-parse', '--git-common-dir']);
    if (!commonDir) throw new NotSaved('no_repository');
    const real = fs.realpathSync(path.resolve(cwd, commonDir));
    this.tip = this.readRef();
    this.commonDir = real;
    this.startAlive();
  }

  /**
   * The save that the run's ref names, or null when there is none, or git cannot read it.
   * @throws NotSaved when it stands for another ref, such as a branch, which a save would
   *   move, or names no commit
   */
  private readRef(): string | null {
    const cwd = this.options.workingDirectory;
    if (git(cwd, ['symbolic-ref', '-q', this.ref]) !== null) throw new NotSaved('ref_not_usable');
    const id = git(cwd, ['rev-parse', '-q', '--verify', this.ref]);
    if (id !== null && git(cwd, ['rev-parse', '-q', '--verify', `${this.ref}^{commit}`]) !== id) throw new NotSaved('ref_not_usable');
    return id;
  }

  /** Write one save, and move the ref to it. @throws NotSaved */
  private write(): void {
    this.open();
    const cwd = this.options.workingDirectory;
    const head = git(cwd, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    const { files, updatedAt } = this.summary({
      commit: head !== null && FACT_FORMS.commit.test(head) ? head : null,
      unsaved: this.countUnsaved(),
    });

    const blob = (content: Buffer): string => need(cwd, ['hash-object', '-w', '--stdin'], { input: content });
    const tree = (entries: string[]): string => need(cwd, ['mktree', '-z'], { input: entries.join('') });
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
    const commit = need(cwd, ['commit-tree', tree(entries), ...parents, '-m', message], { env });

    const move = (from: string | null): boolean =>
      git(cwd, ['update-ref', '--no-deref', this.ref, commit, from ?? '0'.repeat(commit.length)], { env }) !== null;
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
      return {
        files: {
          suffix,
          state: { name, content },
          // A caller of the SDK may keep its plan elsewhere, and a log can be missing when it could not be written
          plan: readSummaryFile(path.join(planDir, 'plan.json')),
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

  private async whyNotPushed(): Promise<RunPushReason | undefined> {
    const cwd = this.options.workingDirectory;
    try {
      // Without the remote, git would take the name for a folder
      if (git(cwd, ['remote', 'get-url', RUN_SAVE_REMOTE]) === null) return 'no_remote';
      // The project's config may add tags and submodules to a push. Its hooks run as for any other
      const args = ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', RUN_SAVE_REMOTE, `${this.tip ?? ''}:${this.ref}`];
      const limit = Math.min(this.options.pushTimeoutMs ?? PUSH_TIMEOUT_MS, MAX_TIMEOUT_MS);
      let refusal: ReturnType<typeof refusalOf>;
      // The code host also refuses when two runners push at the same moment. Asked again, git sees the other's save
      for (let attempt = 1; attempt <= 2; attempt++) {
        const answer = await runPush(cwd, args, limit);
        if (answer.timedOut) return 'push_timeout';
        if (answer.ok) return undefined;
        refusal = refusalOf(answer.output, this.ref);
        if (refusal !== 'refused') break;
      }
      if (refusal === 'behind') this.refuse();
      return refusal === undefined ? 'push_failed' : 'push_refused';
    } catch {
      return 'push_failed';
    }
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

  private startAlive(): void {
    this.refreshAlive();
    this.aliveTimer = setInterval(() => this.refreshAlive(), ALIVE_INTERVAL_MS);
    // It does not keep the process running
    this.aliveTimer.unref();
  }

  /** Say that this process works on the run. It is for a reader on this machine: nothing depends on it */
  private refreshAlive(): void {
    const file = this.aliveFile();
    if (!file || this.ended) return;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Made new, so that nothing that is in its place is written to
      fs.rmSync(temporary, { force: true });
      fs.writeFileSync(temporary, `${JSON.stringify({ host: os.hostname(), pid: process.pid, updated_at: new Date().toISOString() })}\n`, { flag: 'wx' });
      fs.renameSync(temporary, file);
    } catch {
      // A reader then takes the run for one that was interrupted
    }
  }

  private isOwn(file: string): boolean {
    const { host, pid } = JSON.parse(readSummaryFile(file)?.toString('utf-8') ?? '{}') as { host?: unknown; pid?: unknown };
    return host === os.hostname() && pid === process.pid;
  }
}
