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
 *     notes/                            (written by the Event Gateway, mcp/server)
 *
 * A commit step may stage everything, so a file is written only when git says
 * that its path is ignored.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parseRunId } from '../paths.js';
import type { RunWarningCode } from './run-events.js';
import type { RunStateStore } from './run-state.js';

const DETAIL_DIR = 'detail';

export interface RunDetailOptions {
  /** Directory that a warning names the detail folder relative to */
  workingDirectory: string;
  /** Called once, the first time a file could not be written */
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

/** Whether git ignores the file `name` in `dir`. No answer (no repository, no git) counts as no. */
function isIgnored(dir: string, name: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', '--', name], { cwd: dir, env: gitEnvironment(), stdio: 'ignore' }).status === 0;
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

/** A value as one line of JSON, or a line that says that it has no such form */
function jsonLine(value: unknown): string {
  let line: string | undefined;
  try {
    line = JSON.stringify(value);
  } catch {
    // A value that refers to itself, a number that JSON does not have, or too much text
  }
  return `${line ?? '{"type":"not_written","reason":"not_json"}'}\n`;
}

/** Add a line to a file that is there. One that is gone is not made again: it would look like the whole */
function appendLine(file: string, line: string): void {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    fs.writeFileSync(fd, line, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes the local detail of one run. Nothing here throws: a run goes on
 * without its detail, and the caller is warned once. A transcript that lacks its
 * end has a warning of its own, once.
 */
export class RunDetail {
  private warned = false;
  private transcriptWarned = false;

  constructor(
    private readonly runState: RunStateStore,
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
          appendLine(file, line);
        } catch {
          // No line comes after one that is missing
          file = undefined;
          this.warnTranscript();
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

  /**
   * Write a file of the detail folder itself. Unlike a step's file it gives no
   * warning when it is not written.
   */
  writeOwnFile(name: string, content: string): boolean {
    return this.write(undefined, name, content, () => undefined) !== undefined;
  }

  private currentAttempt(phase: string, stepId: string): string {
    return path.join('steps', attemptFolder(phase, stepId, this.runState.stepAttempts(phase, stepId)));
  }

  /** Write a file in a folder of the detail folder, or in the detail folder itself */
  private write(
    folder: string | undefined,
    name: string,
    content: string,
    warn: (code: RunWarningCode, why: string) => void = (code, why) => this.warn(code, why)
  ): string | undefined {
    let createdDir: string | undefined;
    try {
      // The question to git is asked of the real path, wherever the project keeps its runs
      const detailDir = path.join(fs.realpathSync(this.planDir), this.runSuffix, DETAIL_DIR);
      if (fs.mkdirSync(detailDir, { recursive: true }) !== undefined) createdDir = detailDir;
      const ignoreFile = path.join(detailDir, '.gitignore');
      if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, '*\n', 'utf-8');

      const dir = path.join(detailDir, folder ?? '.');
      fs.mkdirSync(dir, { recursive: true });
      const realDir = fs.realpathSync(dir);
      if (isIgnored(realDir, name)) {
        const file = path.join(realDir, name);
        fs.writeFileSync(file, content, 'utf-8');
        return file;
      }
      warn('detail_not_ignored', `git did not confirm that ${this.displayDir()} is ignored, and a file there could be committed`);
    } catch {
      warn('detail_not_written', `${this.displayDir()} could not be written`);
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

  private warn(code: RunWarningCode, why: string): void {
    if (this.warned) return;
    this.warned = true;
    this.options.onWarning?.(`Step output, transcripts and error details of this run are not saved: ${why}`, code);
  }

  private warnTranscript(): void {
    if (this.transcriptWarned) return;
    this.transcriptWarned = true;
    this.options.onWarning?.(
      `The transcript of a step is not complete: a line could not be added to it in ${this.displayDir()}`, 'transcript_not_written'
    );
  }
}
