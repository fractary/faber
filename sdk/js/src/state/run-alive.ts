/**
 * @fractary/faber - Run Alive
 *
 * The liveness file of a run: which process on which machine works on it. It is in the
 * folder that all worktrees of the repository share, where no commit step can stage it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { statusOf } from './run-detail.js';
import { readSummaryFile } from './run-ref.js';

/** How long one process can keep others from the liveness file. It needs a few milliseconds, unless it was killed */
const LOCK_LIMIT_MS = 5_000;
/** How often the liveness file is written while a step runs */
const ALIVE_INTERVAL_MS = 30_000;

/** Keeps the liveness file of one run while its runner works */
export class RunAlive {
  private timer?: NodeJS.Timeout;
  private ended = false;

  /** @param file - Its absolute path (see `RunRef.aliveFile`) */
  constructor(readonly file: string) {}

  /** Whether this process says that it works on the run */
  get isHeld(): boolean {
    return this.timer !== undefined;
  }

  /**
   * Take the run's liveness file, and keep it up to date from then on. One that a dead process
   * left is taken over, and so is one that cannot be read or is from another machine. Only one
   * process at a time looks at the file and replaces it.
   * @returns The runner on this machine that has it and is alive
   */
  async hold(): Promise<{ pid: number } | undefined> {
    const { file } = this;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const release = await lock(`${file}.lock`);
      try {
        const pid = liveRunner(readAlive(file));
        if (pid !== undefined) return { pid };
        const temporary = this.write(file);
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
    this.timer = setInterval(() => this.refresh(), ALIVE_INTERVAL_MS);
    // It does not keep the process running
    this.timer.unref();
    return undefined;
  }

  /** @returns The path of a new file beside the liveness file that says what that should say now */
  private write(file: string): string {
    const temporary = `${file}.${process.pid}.tmp`;
    // Made new, so that nothing that is in its place is written to
    fs.rmSync(temporary, { force: true });
    fs.writeFileSync(temporary, `${JSON.stringify({ host: os.hostname(), pid: process.pid, updated_at: new Date().toISOString() })}\n`, { flag: 'wx' });
    return temporary;
  }

  /** Say again that this process works on the run. Another runner's file stays */
  refresh(): void {
    const { file } = this;
    if (!this.timer || this.ended) return;
    try {
      const isThere = statusOf(file) !== undefined;
      // While it is there, no other runner takes it: this process is alive
      if (isThere && !this.isOwn(file)) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = this.write(file);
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

  /** The runner stops: it is not alive any more */
  end(): void {
    this.ended = true;
    clearInterval(this.timer);
    try {
      // A second runner of the run can have put its own there
      if (this.isOwn(this.file)) fs.rmSync(this.file, { force: true });
    } catch {
      // Its process ID says the same once this process has ended
    }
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
