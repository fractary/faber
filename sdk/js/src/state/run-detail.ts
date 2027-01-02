/**
 * @fractary/faber - Run Detail
 *
 * Local detail of a plan-scoped run: text that can hold a secret, such as a
 * command's output or the errors a session listed. The state file is committed
 * and holds no such text; it is kept in a folder of the run that git ignores:
 *
 *   .fractary/faber/runs/{plan_id}/state-{run_suffix}.json   (committed)
 *   .fractary/faber/runs/{plan_id}/{run_suffix}/detail/      (never committed)
 *     .gitignore
 *     .archive.json                     (what storage has, see run-detail-archive.ts)
 *     steps/{phase}.{step_id}.{attempt}/
 *     replaced/{n}/                     (a state file and a log that a restore replaced, see run-restore.ts)
 *
 * A commit step may stage everything, so a file is written only when git says
 * that its path is ignored. The steps of a run can change the folder while it goes
 * on, so nothing there is trusted: no link is followed, a file that is not a plain
 * one is not written, and the folder's ignore rule is put back when it is gone.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parseRunId } from '../paths.js';
import type { RunWarningCode } from './run-events.js';
import type { RunStateStore } from './run-state.js';

const DETAIL_DIR = 'detail';
/** Where the files of the record are that a restore replaced */
const REPLACED_DIR = 'replaced';
const IGNORE_FILE = '.gitignore';
/** Folder in the detail folder where its ignore file is made before it gets its place */
const MAKING_DIR = '.making';
/** The rule that hides the whole folder, this file included */
const IGNORE_RULE = '*';
/** Longest that git may take to answer */
export const GIT_TIMEOUT_MS = 10_000;

export interface RunDetailOptions {
  /** Directory that a warning names the detail folder relative to */
  workingDirectory: string;
  /** Called once for each code, when a file could not be written or could have been committed */
  onWarning?: (message: string, code: RunWarningCode) => void;
}

/** Variables that name a repository or its parts, which git sets for a hook and the programs it starts */
const GIT_LOCATION_VARIABLES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];

/**
 * The environment for a question to git about the repository a folder is in. The
 * variables it lacks would make git answer for the repository they name, or find none.
 */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const variable of GIT_LOCATION_VARIABLES) delete env[variable];
  return env;
}

/** What is at a path, without following a link there. Undefined when there is nothing, on every version of Node */
export function statusOf(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    // ENOTDIR: a part of the path is a file
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

/**
 * Open a plain file by its real path, without waiting and without following a link.
 * @param file - A path whose folder is a real path
 * @throws Error if it is anything else, such as a named pipe, on which an open waits for
 *   ever, or if a folder above it became a link meanwhile
 */
export function openPlain(file: string, flags: number): number {
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o666);
  try {
    const opened = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev || fs.realpathSync(file) !== file) {
      throw new Error('It is not a plain file of this folder');
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * The content of a plain file, without waiting. A link to one is followed.
 * @throws Error if it is anything else, such as a named pipe, and when it cannot be read
 */
export function readPlainFile(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Write to a plain file that no other name has: what goes to one that git can stage would be there too */
function writePlain(file: string, content: string | Buffer, mode: 'replace' | 'append'): void {
  const { O_WRONLY, O_CREAT, O_APPEND } = fs.constants;
  // A file that is gone is not made again to append to it: it would look like the whole
  const fd = openPlain(file, O_WRONLY | (mode === 'replace' ? O_CREAT : O_APPEND));
  try {
    if (fs.fstatSync(fd).nlink !== 1) throw new Error('The file has another name, or none');
    if (mode === 'replace') fs.ftruncateSync(fd);
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

/** The real path of a folder that is not a link. @throws Error when it is anything else */
export function plainFolder(dir: string): string {
  if (!statusOf(dir)?.isDirectory()) throw new Error('It is not a folder');
  return fs.realpathSync(dir);
}

/** Whether the folder's ignore file is a plain file with the one rule */
function hasIgnoreRule(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openPlain(file, fs.constants.O_RDONLY);
    return fs.fstatSync(fd).size <= 16 && fs.readFileSync(fd, 'utf-8').trim() === IGNORE_RULE;
  } catch {
    // Git could not read it either
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Whether git ignores the file `name` in `dir`. No answer (no repository, no git) counts as no. */
function isIgnored(dir: string, name: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', '--', name], { cwd: dir, env: gitEnvironment(), stdio: 'ignore', timeout: GIT_TIMEOUT_MS }).status === 0;
}

/** The folder of a step's attempt, in `steps/`. A step ID from before IDs were checked can hold any text */
export function attemptFolder(phase: string, stepId: string, attempt: number): string {
  return `${phase}.${stepId.replace(/[^A-Za-z0-9_.-]/g, '_')}.${attempt}`;
}

/** A file of a step's attempt that gets one line at a time */
export interface RunDetailLog {
  /** Write a value as a line of JSON. Nothing is thrown, whatever the value */
  append: (value: unknown) => void;
  /** Number of values it was given, whether or not they could be written */
  readonly count: number;
}

const NOT_JSON = '{"type":"not_written","reason":"not_json"}\n';

/** A value as one line of JSON, or a line that says that it has no such form */
function jsonLine(value: unknown): string {
  try {
    const json = JSON.stringify(value) as string | undefined;
    return json === undefined ? NOT_JSON : `${json}\n`;
  } catch {
    // A value that refers to itself, a number that JSON does not have, or too much text
    return NOT_JSON;
  }
}

/**
 * Writes the local detail of one run. Nothing here throws: a run goes on
 * without its detail, and the caller is warned once. A transcript that lacks its
 * end has a warning of its own, and so has an ignore rule that was gone, once.
 */
export class RunDetail {
  private readonly warned = new Set<RunWarningCode>();
  private notSaved = false;

  constructor(
    /** Of a store, what says where the detail is. A record that is replaced can be one that no store loads */
    private readonly runState: Pick<RunStateStore, 'runId' | 'statePath' | 'stepAttempts'>,
    private readonly options: RunDetailOptions
  ) {}

  /** The run's detail folder, next to its state file */
  get dir(): string {
    return path.join(this.planDir, this.runSuffix, DETAIL_DIR);
  }

  /**
   * Write a detail file of a step's current attempt.
   * @returns The file's absolute path, or undefined when it was not written
   */
  writeStepFile(phase: string, stepId: string, name: string, content: string): string | undefined {
    return this.write(this.currentAttempt(phase, stepId), name, content);
  }

  /**
   * Start a transcript of a step's current attempt: a line goes to the file as soon
   * as it is given, so that a crash keeps those before it. The file is made with its
   * first line, and git is asked about it once, then. A line that comes after the
   * attempt ended still goes to this file.
   */
  transcript(phase: string, stepId: string, name = 'transcript.jsonl'): RunDetailLog {
    const folder = this.currentAttempt(phase, stepId);
    let count = 0;
    let file: string | undefined;
    const append = (value: unknown): void => {
      const line = jsonLine(value);
      if (count++ === 0) {
        file = this.write(folder, name, line);
      } else if (file !== undefined) {
        try {
          // The session can have changed the folder since the last line
          const gone = this.keepIgnored(plainFolder(this.dir));
          if (gone && !isIgnored(path.dirname(file), name)) throw new Error('Git does not ignore it');
          writePlain(file, line, 'append');
        } catch {
          // No line comes after one that is missing
          file = undefined;
          this.warn('transcript_not_written', `The transcript of a step is not complete: a line could not be added to it in ${this.displayDir()}`);
        }
      }
    };
    return {
      append,
      get count(): number {
        return count;
      },
    };
  }

  /** Write a file of the detail folder itself: what the archive has sent */
  writeOwnFile(name: string, content: string): boolean {
    return this.write('.', name, content, 'The list of what is archived of this run is not saved') !== undefined;
  }

  /**
   * Keep files of the record that a restore is about to replace, in a new folder `replaced/{n}`.
   * @returns The folder's absolute path, or undefined when not all of them were written
   */
  keepReplaced(files: Array<{ name: string; content: Buffer }>): string | undefined {
    let replaced: string | undefined;
    try {
      const parent = path.join(this.dir, REPLACED_DIR);
      const numbers = statusOf(parent) ? fs.readdirSync(parent).map(Number).filter(Number.isSafeInteger) : [];
      const folder = path.join(REPLACED_DIR, String(Math.max(0, ...numbers) + 1));
      replaced = path.join(this.dir, folder);
      if (files.every(({ name, content }) => this.write(folder, name, content, 'What a restore replaced is not kept') !== undefined)) return replaced;
    } catch {
      // As when one of them was not written
    }
    try {
      // Half of a record would look like one that was replaced
      if (replaced !== undefined) fs.rmSync(replaced, { recursive: true, force: true });
    } catch {
      // It stays, in a folder that git ignores
    }
    return undefined;
  }

  /**
   * Put the folder's ignore rule back when a step took it away, and warn. For a stop of
   * the run, after which nothing is written there. Without a folder there is nothing to do.
   */
  restoreIgnoreRule(): void {
    try {
      if (statusOf(this.dir)?.isDirectory()) this.keepIgnored(plainFolder(this.dir));
    } catch {
      // The warning is given before the rule is written
    }
  }

  /**
   * See that the folder's ignore rule is there.
   * @returns Whether it was gone, or something else was in its place
   */
  private keepIgnored(realDir: string, isNew = false): boolean {
    const file = path.join(realDir, IGNORE_FILE);
    if (hasIgnoreRule(file)) return false;
    if (!isNew) {
      this.warn('detail_not_ignored',
        `${this.displayDir()} had lost its own ignore rule, which is put back. Until then, its files could be committed`);
    }
    // Until the rule is there, git could stage the file. It is made in a folder that it makes git
    // ignore there too, and gets its place with its content
    const making = path.join(realDir, MAKING_DIR);
    fs.rmSync(making, { recursive: true, force: true });
    try {
      fs.mkdirSync(making);
      const made = path.join(making, IGNORE_FILE);
      fs.writeFileSync(made, `${IGNORE_RULE}\n`, { flag: 'wx' });
      if (statusOf(file)?.isDirectory()) fs.rmSync(file, { recursive: true, force: true });
      fs.renameSync(made, file);
    } finally {
      fs.rmSync(making, { recursive: true, force: true });
    }
    return true;
  }

  private currentAttempt(phase: string, stepId: string): string {
    return path.join('steps', attemptFolder(phase, stepId, this.runState.stepAttempts(phase, stepId)));
  }

  /** Write a file in a folder of the detail folder, or in the detail folder itself (`.`) */
  private write(
    folder: string,
    name: string,
    content: string | Buffer,
    what = 'Step output, transcripts and error details of this run are not saved'
  ): string | undefined {
    let createdDir: string | undefined;
    try {
      // The question to git is asked of the real path, wherever the project keeps its runs
      const detailDir = path.join(fs.realpathSync(this.planDir), this.runSuffix, DETAIL_DIR);
      if (fs.mkdirSync(detailDir, { recursive: true }) !== undefined) createdDir = detailDir;
      let dir = plainFolder(detailDir);
      this.keepIgnored(dir, createdDir !== undefined);
      for (const part of path.normalize(folder).split(path.sep).filter((each) => each !== '.')) {
        dir = path.join(dir, part);
        if (!statusOf(dir)) fs.mkdirSync(dir);
        // A link could lead to a folder that the ignore rule does not cover
        plainFolder(dir);
      }
      if (isIgnored(dir, name)) {
        const file = path.join(dir, name);
        writePlain(file, content, 'replace');
        return file;
      }
      this.warnNotSaved('detail_not_ignored', `${what}: git did not confirm that ${this.displayDir()} is ignored, and a file there could be committed`);
    } catch {
      this.warnNotSaved('detail_not_written', `${what}: ${this.displayDir()} could not be written`);
    }
    // Leave no empty detail folder behind, which would look like saved detail
    try {
      if (createdDir) fs.rmSync(createdDir, { recursive: true, force: true });
    } catch {
      // It holds only empty folders and its .gitignore
    }
    return undefined;
  }

  private get planDir(): string {
    return path.dirname(path.resolve(this.runState.statePath));
  }

  private get runSuffix(): string {
    const suffix = parseRunId(this.runState.runId)?.suffix;
    if (!suffix) throw new Error(`Invalid run ID: ${this.runState.runId}`);
    return suffix;
  }

  /** The detail folder for a message: never an absolute path of the machine */
  private displayDir(): string {
    const relative = path.relative(path.resolve(this.options.workingDirectory), this.dir);
    return relative.startsWith('..') || path.isAbsolute(relative)
      ? path.join(path.basename(this.planDir), this.runSuffix, DETAIL_DIR)
      : relative;
  }

  /** One warning says that detail is not saved, whatever the reason */
  private warnNotSaved(code: RunWarningCode, message: string): void {
    if (this.notSaved) return;
    this.notSaved = true;
    this.warn(code, message);
  }

  private warn(code: RunWarningCode, message: string): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    try {
      this.options.onWarning?.(message, code);
    } catch {
      // The run does not stop for what its caller does about a warning
    }
  }
}
