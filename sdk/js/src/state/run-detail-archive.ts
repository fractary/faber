/**
 * @fractary/faber - Run Detail Archive
 *
 * Sends the local detail of a run (run-detail.ts) to a storage that the project
 * names, at each stop of the run, so that it can be read after the machine is gone:
 *
 *   runs/{plan_id}/{run_suffix}/detail/{path in the detail folder}
 *
 * A file is sent when it is new or has changed since it was last sent. What was
 * sent is in a manifest in the detail folder, which git ignores like the rest.
 * Nothing is deleted, here or in storage.
 *
 * The committed record says what is in storage and under which name, and never an
 * address, a folder or what storage answered. Nothing here fails a run: what goes
 * wrong means "not archived", with one warning at the stop.
 */

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseRunId } from '../paths.js';
import { attemptFolder, gitEnvironment } from './run-detail.js';
import type { RunDetail } from './run-detail.js';
import type { RunArchiveReason } from './run-events.js';
import { writableStorageName } from './run-facts.js';
import type { RunArchivedAttempt, RunDetailArchiveStop } from './run-state.js';
import type { RunStateStore } from './run-state.js';

/** Longest that the archive of one stop may take */
export const ARCHIVE_TIMEOUT_MS = 120_000;
/** Longest that git may take to answer */
const GIT_TIMEOUT_MS = 10_000;
/** Most that git may print: a path for every file */
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;

const MANIFEST = '.archive.json';
/** Files of the detail folder itself that stay on the machine */
const KEPT_BACK = new Set(['.gitignore', MANIFEST]);

/** Takes the content of a file under a key. `Storage` of `@fractary/core/file` is one */
export interface RunDetailStorage {
  write(id: string, content: string | Buffer): Promise<string>;
}

/** Where a project wants the detail of its runs. `readDetailArchive` makes one from its config */
export interface RunDetailArchive {
  /** The storage's name in the project's config. The record has it when it is in its form */
  name: string;
  /** Absent when `problem` says why there is none */
  storage?: RunDetailStorage;
  /**
   * The folder on this machine that the storage writes to, if it is one. Each stop checks
   * that no file there could be committed
   */
  localDir?: string;
  /** Stands for the place behind the name: when it changes, everything is sent again. Kept in local detail only */
  target?: string;
  problem?: Extract<RunArchiveReason, 'config_not_readable' | 'source_not_found' | 'source_not_usable'>;
  /** Text behind `problem`, for a person at the machine */
  error?: string;
}

/** What a stop archived, for the caller */
export interface RunDetailArchiveOutcome extends Omit<RunDetailArchiveStop, 'attempts'> {
  /** Why some of it is not archived. Absent when all is, when there is nothing, and when no storage is configured */
  reason?: RunArchiveReason;
  /** Text behind `reason`, for a person at the machine. It can name folders and addresses, so it is never saved */
  error?: string;
}

/** An attempt of a step */
export interface RunStepAttempt {
  phase: string;
  step: string;
  attempt: number;
}

export interface ArchiveOptions {
  /** The attempts that ran since the last stop */
  ran: RunStepAttempt[];
  timeoutMs: number;
  onWarning: (message: string) => void;
}

/** What a warning says for a person. It quotes nothing from outside */
const SENTENCES: Record<RunArchiveReason, string> = {
  config_not_readable: 'the project\'s .fractary/config.yaml cannot be read',
  source_name_form: 'the name in faber.runs.detail_archive may hold only lower-case letters, digits, hyphens and underscores, and at most 64 characters',
  source_not_found: 'file.handlers has no entry with the name in faber.runs.detail_archive',
  source_not_usable: 'the settings of the storage that faber.runs.detail_archive names cannot be used',
  local_source_not_ignored: 'the storage is a folder in a git work tree, and git did not confirm that it is ignored',
  local_source_in_detail: 'the storage is a folder in the run\'s own detail',
  read_failed: 'a file of it could not be read',
  write_failed: 'the storage did not take every file',
  timeout: 'the storage took too long',
};

/** What is in storage, by path in the detail folder */
type Sent = Map<string, { size: number; sha256: string }>;

const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Every regular file under a folder, relative to it, with forward slashes. No link is followed */
function filesUnder(dir: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return filesUnder(dir, `${name}/`);
    return entry.isFile() && !KEPT_BACK.has(name) ? [name] : [];
  });
}

/** The files of the detail folder. None when it is not there, or is no folder */
function detailFiles(dir: string): string[] {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? filesUnder(dir).sort() : [];
}

/** The content of a regular file. It can have become a link or a pipe since it was listed */
function readFile(file: string): Buffer {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants as Partial<typeof fs.constants> & { O_RDONLY: number };
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('It is no regular file');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** What the manifest says is at this place. Nothing, when it is about another place or cannot be read */
function readManifest(file: string, storage: string, target: string | null): Sent {
  const sent: Sent = new Map();
  try {
    const manifest = JSON.parse(readFile(file).toString('utf-8')) as { storage?: unknown; target?: unknown; files?: unknown };
    if (manifest.storage !== storage || manifest.target !== target) return sent;
    for (const [name, entry] of Object.entries(manifest.files ?? {})) {
      const { size, sha256: hash } = (entry ?? {}) as { size?: unknown; sha256?: unknown };
      if (typeof size === 'number' && typeof hash === 'string') sent.set(name, { size, sha256: hash });
    }
  } catch {
    // Everything is sent again
  }
  return sent;
}

/** The real path of a folder that may not be there yet, and the nearest folder above it that is */
function realFolder(dir: string): { real: string; existing: string } {
  let existing = path.resolve(dir);
  while (!fs.statSync(existing, { throwIfNoEntry: false })?.isDirectory() && existing !== path.dirname(existing)) {
    existing = path.dirname(existing);
  }
  const real = fs.realpathSync(existing);
  return { real: path.join(real, path.relative(existing, path.resolve(dir))), existing: real };
}

function git(cwd: string, args: string[], input?: string): string | null {
  const { status, stdout } = spawnSync('git', args, {
    cwd, env: gitEnvironment(), encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT,
  });
  return status === 0 ? stdout : null;
}

/** Whether a folder is in a git work tree. A repository above it counts, also when git gives no answer about it */
function inWorkTree(dir: string): boolean {
  for (let each = dir; ; each = path.dirname(each)) {
    if (fs.existsSync(path.join(each, '.git'))) return true;
    if (each === path.dirname(each)) break;
  }
  return git(dir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
}

/**
 * Why files may not be written to a folder of this machine, if so: a commit step may
 * stage everything, so git must ignore each of them, as it must in the detail folder.
 */
function localProblem(dir: string, files: string[], detailDir: string): RunArchiveReason | undefined {
  try {
    const { real, existing } = realFolder(dir);
    const own = fs.realpathSync(detailDir);
    if (real === own || real.startsWith(own + path.sep)) return 'local_source_in_detail';
    if (!inWorkTree(existing)) return undefined;
    const targets = files.map((file) => path.join(real, file));
    const ignored = git(existing, ['check-ignore', '-z', '--stdin'], targets.map((file) => `${file}\0`).join(''));
    const confirmed = new Set(ignored?.split('\0'));
    return targets.every((file) => confirmed.has(file)) ? undefined : 'local_source_not_ignored';
  } catch {
    return 'local_source_not_ignored';
  }
}

/** Wait for a write, at most for the time that is left. What comes of it later is ignored */
async function within(ms: number, write: () => unknown): Promise<'written' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(write).then(() => 'written' as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends the detail of one run to a storage that has a name in its form */
class DetailSender {
  /** Files that are in storage as they are here */
  private readonly inStorage = new Set<string>();
  /** Attempt folders with files that were not in storage before this stop */
  readonly pending = new Set<string>();
  sentCount = 0;
  reason?: RunArchiveReason;
  error?: string;

  private files: string[] = [];

  constructor(
    private readonly detail: RunDetail,
    private readonly archive: RunDetailArchive,
    private readonly name: string,
    private readonly prefix: string
  ) {}

  async send(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const { storage, localDir, target = null } = this.archive;
    if (typeof storage?.write !== 'function') return this.fail('source_not_usable');
    try {
      this.files = detailFiles(this.detail.dir);
    } catch (error) {
      return this.fail('read_failed', error);
    }
    if (this.files.length === 0) return;
    const problem = localDir === undefined ? undefined : localProblem(path.join(localDir, this.prefix), this.files, this.detail.dir);
    if (problem) return this.fail(problem);

    const sent = readManifest(path.join(this.detail.dir, MANIFEST), this.name, target);
    for (const file of this.files) {
      let content: Buffer;
      try {
        content = readFile(path.join(this.detail.dir, file));
      } catch (error) {
        this.pending.add(attemptOf(file));
        this.fail('read_failed', error);
        continue;
      }
      const facts = { size: content.length, sha256: sha256(content) };
      const before = sent.get(file);
      if (before?.size === facts.size && before.sha256 === facts.sha256) {
        this.inStorage.add(file);
        continue;
      }
      this.pending.add(attemptOf(file));
      // After the time is over, the other files are only compared
      if (this.reason === 'timeout') continue;
      try {
        const left = deadline - Date.now();
        if (left <= 0 || await within(left, () => storage.write(`${this.prefix}/${file}`, content)) === 'timeout') {
          this.fail('timeout');
          continue;
        }
      } catch (error) {
        this.fail('write_failed', error);
        continue;
      }
      this.inStorage.add(file);
      this.sentCount++;
      sent.set(file, facts);
      // When this fails, the file is sent once more at the next stop
      this.detail.writeOwnFile(MANIFEST, `${JSON.stringify({ storage: this.name, target, files: Object.fromEntries(sent) }, null, 2)}\n`);
    }
  }

  /** Whether all files are in storage. False when there are none */
  get complete(): boolean {
    return this.files.length > 0 && this.files.every((file) => this.inStorage.has(file));
  }

  /** Whether all files of an attempt are in storage. Undefined when it has none here */
  isArchived(folder: string): boolean | undefined {
    const files = this.files.filter((file) => attemptOf(file) === folder);
    return files.length === 0 ? undefined : files.every((file) => this.inStorage.has(file));
  }

  /** A timeout takes the place of an earlier reason: it ends the stop's archive */
  private fail(reason: RunArchiveReason, error?: unknown): void {
    if (this.reason !== undefined && reason !== 'timeout') return;
    this.reason = reason;
    this.error = error === undefined ? undefined : errorText(error);
  }
}

/** The attempt folder that a file is in, or an empty string for a file that belongs to none */
function attemptOf(file: string): string {
  const [steps, folder, ...rest] = file.split('/');
  return steps === 'steps' && rest.length > 0 ? folder : '';
}

/**
 * The attempts a stop handled: those that ran, and earlier ones whose folder had files
 * to send. An earlier one is found by its folder's name, among the steps of the state.
 */
function handledAttempts(runState: RunStateStore, ran: RunStepAttempt[], sender: DetailSender | undefined): RunArchivedAttempt[] {
  const handled = new Map(ran.map((each) => [attemptFolder(each.phase, each.step, each.attempt), each]));
  const earlier = new Map<string, RunStepAttempt>();
  for (const [phase, { steps }] of Object.entries(runState.state.phases)) {
    for (const step of Object.keys(steps ?? {})) {
      for (const folder of sender?.pending ?? []) {
        const attempt = Number(/\.([1-9][0-9]{0,8})$/.exec(folder)?.[1]);
        if (!handled.has(folder) && folder === attemptFolder(phase, step, attempt)) earlier.set(folder, { phase, step, attempt });
      }
    }
  }
  const byAttempt = [...earlier].sort(([, a], [, b]) => a.attempt - b.attempt);
  return [...byAttempt, ...handled].map(([folder, { phase, step, attempt }]) =>
    ({ phase, step, attempt, archived: sender?.isArchived(folder) === true }));
}

/**
 * Archive the detail of a run that stopped, after its state was saved, and record what
 * is in storage now. It never throws.
 * @param archive - Undefined when the project names no storage: the record then says
 *   that the detail is only here, and there is no warning
 */
export async function archiveRunDetail(
  runState: RunStateStore,
  detail: RunDetail,
  archive: RunDetailArchive | undefined,
  options: ArchiveOptions
): Promise<RunDetailArchiveOutcome> {
  const outcome: RunDetailArchiveOutcome = { storage: null, archived: false, files: 0 };
  try {
    let sender: DetailSender | undefined;
    if (archive) {
      const name = writableStorageName(archive.name);
      const run = parseRunId(runState.runId);
      outcome.storage = name;
      if (archive.problem === 'config_not_readable') outcome.reason = archive.problem;
      else if (name === null) outcome.reason = 'source_name_form';
      else if (archive.problem) outcome.reason = archive.problem;
      else if (run) {
        sender = new DetailSender(detail, archive, name, `runs/${run.planId}/${run.suffix}/detail`);
        await sender.send(options.timeoutMs);
        Object.assign(outcome, { archived: sender.complete, files: sender.sentCount, reason: sender.reason, error: sender.error });
      }
      outcome.error ??= archive.error;
    }
    const { storage, archived, files, reason } = outcome;
    try {
      if (reason) options.onWarning(`Detail of this run is not archived: ${SENTENCES[reason]}`);
    } catch {
      // The run does not stop for what its caller does about a warning
    }
    runState.recordDetailArchive(
      { storage, archived, files, ...(archive && { attempts: handledAttempts(runState, options.ran, sender) }) },
      (phase, step, attempt) => sender?.isArchived(attemptFolder(phase, step, attempt)),
      reason
    );
  } catch {
    // The state of the stop is saved. It lacks only what this would have added
  }
  return Object.fromEntries(Object.entries(outcome).filter(([, value]) => value !== undefined)) as unknown as RunDetailArchiveOutcome;
}
