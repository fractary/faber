/**
 * @fractary/faber - Run Ref
 *
 * The git ref of a run, `refs/faber/runs/{run_id}`: where it is, which save it names,
 * what is in that save, and how it stands to the one on the code host and to the record
 * in a working tree. It is only read here (run-save.ts writes it).
 */

import * as fs from 'fs';
import * as path from 'path';
import { PLAN_ID_PATTERN, parseRunId } from '../paths.js';
import { openPlain, statusOf } from './run-detail.js';
import type { RunPushReason, RunSaveReason } from './run-events.js';
import { FACT_FORMS } from './run-facts.js';
import { git, runGit, withoutLastBreak } from './run-git.js';
import type { GitAnswer, GitOptions } from './run-git.js';

/** Where the refs of runs are. The name of each is the run's ID */
export const RUN_REF_PREFIX = 'refs/faber/runs/';
/** The remote that saves are pushed to */
export const RUN_SAVE_REMOTE = 'origin';
/** Longest that one push may take. The first one can carry the work's commits too */
export const PUSH_TIMEOUT_MS = 120_000;
/** Longest that the question to the remote may take when a run starts */
export const ASK_TIMEOUT_MS = 30_000;
/** Most of a run's last saves in which an earlier one is looked for */
const MAX_SAVES = 1_000;
/** Largest event of a session that is read, and the most of them */
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_EVENTS = 10_000;
/** Largest summary file that is saved */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

/** Who a save names, as its author and its committer */
const IDENTITY = { name: 'FABER runner', email: 'runner@faber.invalid' };

/** The environment of a call that makes a save or moves a ref. Without it git takes the machine's user */
export function saverEnvironment(date?: string): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email,
    ...(date !== undefined && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  };
}

/** Whether an ID can name the ref of a run: it is in FABER's form */
export function canNameRef(runId: string): boolean {
  const run = parseRunId(runId);
  return run !== null && PLAN_ID_PATTERN.test(run.planId);
}

/** Why a save was not written */
export class NotSaved extends Error {
  /** @param refIsBroken - Git said that the run's ref is there and names no save */
  constructor(readonly reason: RunSaveReason, readonly refIsBroken = false) {
    super(reason);
  }
}

/** Where a save on the code host stands to the one here: none there, this one, one that this one continues, or any other */
export type OnRemote = 'none' | 'same' | 'behind' | 'ahead';
/** Where an event log here stands to the one in a save. A longer one goes on from it */
export type LogOnDisk = 'same' | 'longer' | 'behind' | 'differs';

/** The content of a summary file, or undefined when there is none */
export function readSummaryFile(file: string, maxBytes = MAX_FILE_BYTES): Buffer | undefined {
  if (!statusOf(file)) return undefined;
  const fd = openPlain(file, fs.constants.O_RDONLY);
  try {
    if (fs.fstatSync(fd).size > maxBytes) throw new Error('The file is too large');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Text as it is compared: with `\n` for every line break, and none at its end. A checkout or an editor can change them */
export const plainText = (text: string): string => withoutLastBreak(text.replace(/\r\n/g, '\n'));

/** Whether two files hold the same bytes, but for their line breaks */
export function isSameContent(one: Buffer, other: Buffer): boolean {
  // Every byte is one character, so that none that is no text is taken for another one
  const plain = (content: Buffer): string => plainText(content.toString('latin1'));
  return plain(one) === plain(other);
}

/** Where an event log stands to the one in a save, but for the line breaks */
export function compareLogs(here: string, saved: string): LogOnDisk {
  const [ours, theirs] = [plainText(here), plainText(saved)];
  if (ours === theirs) return 'same';
  if (theirs === '' || ours.startsWith(`${theirs}\n`)) return 'longer';
  return theirs.startsWith(ours) ? 'behind' : 'differs';
}

/** The event log in a working tree. Empty when there is none. @throws Error when it is no plain file */
export function readEventLog(eventsPath: string): string {
  const folder = path.dirname(eventsPath);
  if (!statusOf(folder)) return '';
  return readSummaryFile(path.join(fs.realpathSync(folder), path.basename(eventsPath)))?.toString('utf-8') ?? '';
}

/** What sessions say that they finished of a run */
export interface SessionSteps {
  /** Each as `phase:step`, or as `step` when the session named no phase */
  completed: string[];
  /** Whether each event that ends a step could be read */
  isWhole: boolean;
}

/**
 * The steps that sessions finished. Through the event tool, a session writes each event into a
 * file of its own, `{run_suffix}/events/{NNN}-{type}.json`, and not into the event log.
 */
export function readSessionSteps(runDir: string): SessionSteps {
  const steps: SessionSteps = { completed: [], isWhole: true };
  const folder = path.join(runDir, 'events');
  try {
    const status = statusOf(folder);
    if (!status) return steps;
    if (!status.isDirectory()) throw new Error('It is not a folder');
    const real = fs.realpathSync(folder);
    const names = fs.readdirSync(real).filter((name) => /^\d+-step_complete\.json$/.test(name));
    if (names.length > MAX_EVENTS) throw new Error('There are too many');
    for (const name of names) {
      try {
        const event = JSON.parse(readSummaryFile(path.join(real, name), MAX_EVENT_BYTES)?.toString('utf-8') ?? '') as { phase?: unknown; step?: unknown; status?: unknown };
        if (typeof event.step !== 'string') throw new Error('It names no step');
        // A session gives the status only when it is another one
        if (event.status === undefined || event.status === 'completed') steps.completed.push(typeof event.phase === 'string' ? `${event.phase}:${event.step}` : event.step);
      } catch {
        steps.isWhole = false;
      }
    }
  } catch {
    steps.isWhole = false;
  }
  return steps;
}

/** The ref of one run, in the repository that a directory is in. `find` the repository first */
export class RunRef {
  /**
   * The repository's folder that all its worktrees share, by its real path. A step can remove
   * the worktree it works in, so what writes objects and moves the ref names this folder
   */
  private commonDir?: string;
  /** The git folder of the working directory's own worktree, by which it is known to be still there */
  private gitDir?: string;
  /** Whether the remote did not answer in time. The caller sets it back */
  timedOut = false;

  constructor(readonly runId: string, private readonly workingDirectory: string) {}

  get name(): string {
    return `${RUN_REF_PREFIX}${this.runId}`;
  }

  /** Whether the ref has a file of its own here. Git lists none that it cannot read */
  get hasFile(): boolean {
    return this.commonDir !== undefined && statusOf(path.join(this.commonDir, this.name)) !== undefined;
  }

  /** In the folder that all worktrees share, where no commit step can stage it */
  get aliveFile(): string | undefined {
    return this.commonDir && path.join(this.commonDir, 'faber', 'runs', `${this.runId}.alive`);
  }

  get isFound(): boolean {
    return this.commonDir !== undefined;
  }

  /** Find the repository. @throws NotSaved */
  async find(): Promise<void> {
    if (this.commonDir !== undefined) return;
    if (!canNameRef(this.runId)) throw new NotSaved('run_id_form');
    const cwd = this.workingDirectory;
    const commonDir = await git(cwd, ['rev-parse', '--git-common-dir']);
    // Not asked when the first answer took too long
    const gitDir = commonDir && await git(cwd, ['rev-parse', '--absolute-git-dir']);
    if (!commonDir || !gitDir) throw new NotSaved('no_repository');
    this.gitDir = gitDir;
    this.commonDir = fs.realpathSync(path.resolve(cwd, commonDir));
  }

  /** The ref of another run in the same repository, which was found */
  of(runId: string): RunRef {
    const other = new RunRef(runId, this.workingDirectory);
    other.commonDir = this.commonDir;
    other.gitDir = this.gitDir;
    return other;
  }

  /** The head commit of the work, or null when there is none */
  async head(): Promise<string | null> {
    const head = await git(this.workingDirectory, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    return head !== null && FACT_FORMS.commit.test(head) ? head : null;
  }

  /** As `runGit`, in the repository itself and not in a worktree of it */
  run(args: string[], options?: GitOptions): Promise<GitAnswer> {
    const folder = this.commonDir ?? '';
    return runGit(folder, ['--git-dir', folder, ...args], options);
  }

  /** For what a save cannot do without: what git prints. @throws NotSaved */
  async need(args: string[], options?: GitOptions): Promise<string> {
    return withoutLastBreak((await this.needBytes(args, options)).toString('utf-8'));
  }

  private async needBytes(args: string[], options?: GitOptions): Promise<Buffer> {
    const { code, output } = await this.run(args, options);
    if (code !== 0) throw new NotSaved('git_failed');
    return output;
  }

  /**
   * Whether the working directory is still in the worktree it was in. A folder above one
   * that was removed can be in another worktree, or in another repository
   */
  async worktreeStays(): Promise<boolean> {
    return await git(this.workingDirectory, ['rev-parse', '--absolute-git-dir']) === this.gitDir;
  }

  /**
   * The save that the run's ref names, or null when there is none.
   * @throws NotSaved when it stands for another ref, such as a branch, which a save would
   *   move, when it names no commit, and when git does not say
   */
  async read(): Promise<string | null> {
    // Its exit code is 1 for a ref that is none of these, and for one that is missing
    const link = await this.run(['symbolic-ref', '-q', this.name]);
    if (link.code === 0) throw new NotSaved('ref_not_usable', true);
    if (link.code !== 1) throw new NotSaved('git_failed', link.code !== null);
    const named = await this.run(['rev-parse', '-q', '--verify', this.name]);
    if (named.code === 1) return null;
    const id = named.output.toString('utf-8').trim();
    const commit = await this.run(['rev-parse', '-q', '--verify', `${this.name}^{commit}`]);
    if (named.code !== 0 || commit.code === null) throw new NotSaved('git_failed');
    if (commit.code !== 0 || commit.output.toString('utf-8').trim() !== id) throw new NotSaved('ref_not_usable', true);
    return id;
  }

  /**
   * What reads the files of a save, by the names they have there. A file that it does not
   * have is undefined.
   * @param onlyPlain - Whether an entry that is no plain file is refused, such as a link
   * @throws NotSaved, as the function it returns does
   */
  async open(save: string, onlyPlain = false): Promise<(name: string) => Promise<Buffer | undefined>> {
    const listed = (await this.need(['ls-tree', '-r', '-z', save])).split('\0').map((line) => line.split('\t'));
    return async (name) => {
      // A file or a submodule can have the name of a folder above it
      const [entry, at] = listed.find(([, each]) => each === name || (onlyPlain && name.startsWith(`${each}/`))) ?? [];
      if (onlyPlain && entry !== undefined && (at !== name || !/^100(644|755) blob /.test(entry))) throw new NotSaved('ref_not_usable');
      return entry === undefined ? undefined : this.needBytes(['cat-file', 'blob', entry.split(' ')[2]], { maxBuffer: MAX_FILE_BYTES });
    };
  }

  /**
   * Whether git holds this content of a file of the record: in a save, or in one of the thousand
   * up to it. False too when git does not say.
   */
  async isInSave(save: string, name: string, content: Buffer): Promise<boolean> {
    const listed = await this.run(['rev-list', '--first-parent', `--max-count=${MAX_SAVES}`, '--format=%ae %H', save], { maxBuffer: MAX_FILE_BYTES });
    if (listed.code !== 0) return false;
    // After the first save comes the work that it stands on, which is not asked for its files
    const saves = listed.output.toString('utf-8').split('\n').filter((line) => line.startsWith(`${IDENTITY.email} `)).map((line) => line.split(' ')[1]);
    const files = await this.run(['cat-file', '--batch-check=%(objecttype) %(objectname) %(objectsize)'],
      { input: saves.map((each) => `${each}:${name}\n`).join(''), maxBuffer: MAX_FILE_BYTES });
    if (files.code !== 0) return false;
    const lines = content.toString('latin1').split('\n').length;
    const sizes = new Map<string, number>();
    for (const line of files.output.toString('utf-8').split('\n')) {
      const [type, id, size] = line.split(' ');
      // One with another number of bytes than line breaks can make up for is another one
      if (type === 'blob' && Math.abs(Number(size) - content.length) <= lines + 1) sizes.set(id, Number(size));
    }
    // As many in one call as together are no larger than one file may be
    let ids: string[] = [];
    let total = 0;
    const isAmong = async (): Promise<boolean> => {
      const { code, output } = await this.run(['cat-file', '--batch=%(objectname)'], { input: ids.map((id) => `${id}\n`).join(''), maxBuffer: 2 * MAX_FILE_BYTES });
      let at = 0;
      // For each: its ID, a line break, its content, and a line break
      return code === 0 && ids.some((id) => {
        const start = at + id.length + 1;
        at = start + (sizes.get(id) ?? 0) + 1;
        return isSameContent(output.subarray(start, at - 1), content);
      });
    };
    for (const [id, size] of sizes) {
      if (ids.length > 0 && total + size > MAX_FILE_BYTES) {
        if (await isAmong()) return true;
        [ids, total] = [[], 0];
      }
      ids.push(id);
      total += size;
    }
    return ids.length > 0 && isAmong();
  }

  /**
   * Ask the remote which save of the run it has. A remote can have several addresses that a
   * push goes to, and then one that is ahead counts, and after that one that does not answer.
   */
  async ask(tip: string | null, deadline: number): Promise<OnRemote | { reason: RunPushReason }> {
    const place = await this.place();
    const addresses = await git(place.cwd, [...place.args, 'remote', 'get-url', '--push', '--all', RUN_SAVE_REMOTE]);
    if (!addresses) return { reason: 'no_remote' };
    const fetched = await git(place.cwd, [...place.args, 'remote', 'get-url', RUN_SAVE_REMOTE]);
    let worst: OnRemote | { reason: RunPushReason } = 'same';
    for (const address of addresses.split('\n')) {
      // By its name, the remote's own settings count
      const answer = await this.network(place, ['ls-remote', '--', address === fetched ? RUN_SAVE_REMOTE : address, this.name], deadline, true);
      if (answer.code !== 0) {
        worst = { reason: answer.timedOut ? 'push_timeout' : 'push_failed' };
        continue;
      }
      const line = answer.output.toString('utf-8').split('\n').find((each) => each.split('\t')[1] === this.name);
      const there = await this.compareWithRemote(line?.split('\t')[0], tip);
      if (there === 'ahead') return there;
      if (there === undefined) worst = { reason: 'push_failed' };
      else if (there !== 'same' && typeof worst === 'string') worst = there;
    }
    return worst;
  }

  /** @returns Undefined when git does not say. Only what it does say can make the run another runner's */
  private async compareWithRemote(there: string | undefined, tip: string | null): Promise<OnRemote | undefined> {
    if (there === undefined) return 'none';
    if (there === tip) return 'same';
    if (!FACT_FORMS.commit.test(there)) return undefined;
    if (tip === null) return 'ahead';
    const isHere = await this.run(['cat-file', '-e', there]);
    if (isHere.code === 1) return 'ahead';
    if (isHere.code !== 0) return undefined;
    const isOlder = await this.run(['merge-base', '--is-ancestor', there, tip]);
    if (isOlder.code === 0) return 'behind';
    return isOlder.code === 1 ? 'ahead' : undefined;
  }

  /**
   * Where git is called for what the remote and the project's hooks are: the worktree, which can
   * have settings of its own, or the main checkout when the worktree is gone.
   */
  async place(): Promise<{ cwd: string; args: string[] }> {
    if (await this.worktreeStays()) return { cwd: this.workingDirectory, args: [] };
    const commonDir = this.commonDir ?? '';
    return { cwd: path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir, args: ['--git-dir', commonDir] };
  }

  /** A call that talks to the code host */
  async network(place: { cwd: string; args: string[] }, args: string[], deadline: number, read: boolean): Promise<GitAnswer> {
    const timeoutMs = deadline - Date.now();
    const answer = timeoutMs > 0
      ? await runGit(place.cwd, [...place.args, ...args], { timeoutMs, read })
      : { code: null, timedOut: true, output: Buffer.alloc(0) };
    if (answer.timedOut) this.timedOut = true;
    return answer;
  }
}
