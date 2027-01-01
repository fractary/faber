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
 *     steps/{phase}.{step_id}.{attempt}/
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

/**
 * Writes the local detail of one run. Nothing here throws: a run goes on
 * without its detail, and the caller is warned once.
 */
export class RunDetail {
  private warned = false;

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
    let createdDir: string | undefined;
    try {
      // The question to git is asked of the real path, wherever the project keeps its runs
      const detailDir = path.join(fs.realpathSync(this.planDir), this.runSuffix, DETAIL_DIR);
      if (fs.mkdirSync(detailDir, { recursive: true }) !== undefined) createdDir = detailDir;
      const ignoreFile = path.join(detailDir, '.gitignore');
      if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, '*\n', 'utf-8');

      const safeStepId = stepId.replace(/[^A-Za-z0-9_.-]/g, '_');
      const attempt = this.runState.stepAttempts(phase, stepId);
      const stepDir = path.join(detailDir, 'steps', `${phase}.${safeStepId}.${attempt}`);
      fs.mkdirSync(stepDir, { recursive: true });
      const realStepDir = fs.realpathSync(stepDir);
      if (isIgnored(realStepDir, name)) {
        const file = path.join(realStepDir, name);
        fs.writeFileSync(file, content, 'utf-8');
        return file;
      }
      this.warn('detail_not_ignored', `git did not confirm that ${this.displayDir()} is ignored, and a file there could be committed`);
    } catch {
      this.warn('detail_not_written', `${this.displayDir()} could not be written`);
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
    this.options.onWarning?.(`Step output and error details of this run are not saved: ${why}`, code);
  }
}
