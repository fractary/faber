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
import { GIT_TIMEOUT_MS, attemptFolder, gitEnvironment, openPlain, statusOf } from './run-detail.js';
import type { RunDetail } from './run-detail.js';
import type { RunArchiveReason } from './run-events.js';
import { writableStorageName } from './run-facts.js';
import type { RunArchivedAttempt, RunDetailArchiveStop } from './run-state.js';
import type { RunStateStore } from './run-state.js';

/** Longest that the archive of one stop may take */
export const ARCHIVE_TIMEOUT_MS = 120_000;
/** Longest that a timer can wait */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Folders in folders that are looked into. The runner's own files are in the second */
const MAX_DEPTH = 32;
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
  /** Longest that a stop's archive may take. At most what a timer can wait */
  timeoutMs: number;
  onWarning: (message: string) => void;
}

/** What a warning says for a person. It quotes nothing from outside */
const SENTENCES: Record<RunArchiveReason, string> = {
  config_not_readable: 'the project\'s .fractary/config.yaml cannot be read',
  source_name_form: 'the name in faber.runs.detail_archive may hold only lower-case letters, digits, hyphens and underscores, and at most 64 characters',
  source_not_found: 'file.handlers has no entry with the name in faber.runs.detail_archive',
  source_not_usable: 'the settings of the storage that faber.runs.detail_archive names cannot be used',
  local_source_not_ignored: 'the storage is a folder in a git work tree, and git did not confirm that it is ignored, or it holds a link or another file that is not a plain one',
  local_source_in_detail: 'the storage is a folder in the run\'s own detail',
  read_failed: 'a file or folder of it could not be read',
  write_failed: 'the storage did not take every file',
  timeout: 'the storage took too long',
};

/** What is in storage, by path in the detail folder */
type Sent = Map<string, { size: number; sha256: string }>;

const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');

/** The text of anything that was thrown, also of what has none */
function errorText(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return 'an error without text';
  }
}

/**
 * Every regular file under a folder, relative to it, with forward slashes. No link is
 * followed. A folder that cannot be looked into is in the list with a slash at its end.
 */
function filesUnder(dir: string, prefix = '', depth = 0): string[] {
  let entries: fs.Dirent[];
  try {
    if (depth > MAX_DEPTH) return [prefix];
    entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true });
  } catch {
    return [prefix];
  }
  return entries.flatMap((entry) => {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return filesUnder(dir, `${name}/`, depth + 1);
    return entry.isFile() && !KEPT_BACK.has(name) ? [name] : [];
  });
}

/** The content of a plain file. It can have become a link or a pipe since it was listed, or its folder a link */
function readFile(file: string): Buffer {
  const fd = openPlain(file, fs.constants.O_RDONLY);
  try {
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

/** Whether a path is a folder, or a link to one */
function isFolder(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The real path of a folder that may not be there yet, and the nearest folder above it that is */
function realFolder(dir: string): { real: string; existing: string } {
  let existing = path.resolve(dir);
  while (!isFolder(existing) && existing !== path.dirname(existing)) existing = path.dirname(existing);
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
 * Whether a file of a local storage would be written where its path says. A link on the
 * way could lead into a work tree, and a pipe would hold the run.
 * @param onFolder - Called with each folder on the way that is there
 */
function isPlainTarget(root: string, key: string, onFolder?: (dir: string) => void): boolean {
  const parts = key.split('/');
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const status = statusOf(at);
    if (!status) return true;
    if (i === parts.length - 1) return status.isFile() && status.nlink === 1;
    // A file in a folder's place is for the storage to report
    if (status.isFile()) return true;
    if (!status.isDirectory()) return false;
    onFolder?.(at);
  }
  return true;
}

/**
 * Why files may not be written to a folder of this machine, if so: a commit step may
 * stage everything, so git must ignore each of them, as it must in the detail folder.
 */
function localProblem(root: string, prefix: string, files: string[], detailDir: string): RunArchiveReason | undefined {
  try {
    const { real, existing } = realFolder(root);
    const own = path.join(real, prefix);
    if (own === detailDir || own.startsWith(detailDir + path.sep)) return 'local_source_in_detail';

    let inTree = inWorkTree(existing);
    const seen = new Set<string>();
    const look = (dir: string): void => {
      if (seen.has(dir)) return;
      seen.add(dir);
      if (statusOf(path.join(dir, '.git'))) inTree = true;
    };
    if (!files.every((file) => isPlainTarget(real, `${prefix}/${file}`, look))) return 'local_source_not_ignored';
    if (!inTree) return undefined;
    const targets = files.map((file) => path.join(own, file));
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

  /** What there is to send. A folder that could not be looked into has a slash at its end, and is never in storage */
  private files: string[] = [];

  constructor(
    private readonly detail: RunDetail,
    private readonly archive: RunDetailArchive,
    private readonly name: string,
    private readonly prefix: string
  ) {}

  async send(timeoutMs: number): Promise<void> {
    const limit = Number.isNaN(timeoutMs) ? ARCHIVE_TIMEOUT_MS : Math.min(timeoutMs, MAX_TIMEOUT_MS);
    const deadline = Date.now() + limit;
    const { storage, localDir, target = null } = this.archive;
    if (typeof storage?.write !== 'function') return this.fail('source_not_usable');
    let detailDir: string;
    try {
      const status = statusOf(this.detail.dir);
      if (!status) return;
      // What is behind a link is not the run's detail, and the runner writes none there
      if (!status.isDirectory()) return this.fail('read_failed');
      detailDir = fs.realpathSync(this.detail.dir);
      this.files = filesUnder(detailDir).sort();
    } catch (error) {
      return this.fail('read_failed', error);
    }
    const files = this.files.filter((file) => file !== '' && !file.endsWith('/'));
    for (const folder of this.files.filter((file) => !files.includes(file))) {
      this.pending.add(attemptOf(folder));
      this.fail('read_failed');
    }
    if (files.length === 0) return;
    const problem = localDir === undefined ? undefined : localProblem(localDir, this.prefix, files, detailDir);
    if (problem) return this.fail(problem);

    const sent = readManifest(path.join(detailDir, MANIFEST), this.name, target);
    for (const [i, file] of files.entries()) {
      // What nobody looked at is not known to be in storage
      if (Date.now() >= deadline) {
        for (const left of files.slice(i)) this.pending.add(attemptOf(left));
        return this.fail('timeout');
      }
      let content: Buffer;
      try {
        content = readFile(path.join(detailDir, file));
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
      const key = `${this.prefix}/${file}`;
      try {
        if (localDir !== undefined && !isPlainTarget(realFolder(localDir).real, key)) {
          this.fail('local_source_not_ignored');
          continue;
        }
        // Reading took its part of the time
        const left = deadline - Date.now();
        if (left <= 0 || await within(left, () => storage.write(key, content)) === 'timeout') {
          for (const unseen of files.slice(i)) this.pending.add(attemptOf(unseen));
          return this.fail('timeout');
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

  /** The attempt folders that have files here */
  get folders(): Set<string> {
    return new Set(this.files.map(attemptOf));
  }

  /** A timeout takes the place of an earlier reason: it ends the stop's archive */
  fail(reason: RunArchiveReason, error?: unknown): void {
    if (this.reason !== undefined && reason !== 'timeout') return;
    this.reason = reason;
    this.error = error === undefined ? undefined : errorText(error);
  }
}

/** The attempt folder that a file is in, or an empty string for a file that belongs to none */
function attemptOf(file: string): string {
  const [steps, folder, ...rest] = file.split('/');
  return steps === 'steps' && rest.length > 0 ? folder ?? '' : '';
}

/**
 * The attempts a stop handled: those that ran, earlier ones whose folder had files to
 * send, and those of a step whose state does not say yet that its detail is archived
 * while all of it is now, as after an archive that was cut off before its line was
 * written. An earlier one is found by its folder's name, among the attempts that the
 * state counts: a step can make a folder of any name.
 * @returns `unnamed`, whether files to send are in a folder of no such attempt
 */
function handledAttempts(
  runState: RunStateStore,
  ran: RunStepAttempt[],
  sender: DetailSender | undefined
): { attempts: RunArchivedAttempt[]; unnamed: boolean } {
  const steps = new Map(Object.entries(runState.state.phases).flatMap(([phase, state]) =>
    Object.entries(state.steps ?? {}).map(([step, { attempts = 0, detail }]) =>
      [attemptFolder(phase, step, 0).slice(0, -1), { phase, step, attempts, known: detail?.archived === true }] as const)));
  const handled = new Map(ran.map((each) => [attemptFolder(each.phase, each.step, each.attempt), each]));
  const earlier = new Map<string, RunStepAttempt>();
  let unnamed = false;
  for (const folder of sender?.folders ?? []) {
    if (folder === '' || handled.has(folder)) continue;
    const pending = sender?.pending.has(folder) === true;
    const [, name = '', number = '0'] = /^(.*\.)([1-9][0-9]{0,8})$/s.exec(folder) ?? [];
    const step = steps.get(name);
    const attempt = Number(number);
    if (!step || attempt < 1 || attempt > step.attempts) unnamed ||= pending;
    else if (pending || (!step.known && sender?.isArchived(folder) === true)) earlier.set(folder, { phase: step.phase, step: step.step, attempt });
  }
  const byAttempt = [...earlier].sort(([, a], [, b]) => a.attempt - b.attempt);
  const attempts = [...byAttempt, ...handled].map(([folder, { phase, step, attempt }]) =>
    ({ phase, step, attempt, archived: sender?.isArchived(folder) === true }));
  return { attempts, unnamed };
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
  // Nothing of the runner comes after this stop to see that git still ignores the detail
  detail.restoreIgnoreRule();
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
        try {
          await sender.send(options.timeoutMs);
        } catch (error) {
          // A storage can be any object that the caller gave
          sender.fail('write_failed', error);
        }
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
    const { attempts, unnamed } = handledAttempts(runState, options.ran, sender);
    outcome.archived = runState.recordDetailArchive(
      { storage, archived, files, ...(archive && { attempts }) },
      (phase, step, attempt) => sender?.isArchived(attemptFolder(phase, step, attempt)),
      reason,
      unnamed
    ).archived;
  } catch {
    // The state of the stop is saved. It lacks only what this would have added
  }
  return Object.fromEntries(Object.entries(outcome).filter(([, value]) => value !== undefined)) as unknown as RunDetailArchiveOutcome;
}
