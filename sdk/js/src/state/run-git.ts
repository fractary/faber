/**
 * @fractary/faber - Run Git
 *
 * How git is called for the refs of runs (run-save.ts, run-fetch.ts, run-restore.ts):
 * with a time limit, without a question at the terminal, and with an end for all that
 * it started. Nothing that git prints is taken for a fact but the answer that was asked.
 */

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { GIT_TIMEOUT_MS, gitEnvironment } from './run-detail.js';

/** Longest that is waited for the rest of an answer once git has exited: another process can hold it open */
const DRAIN_MS = 1_000;
/** How long a call that is over its limit has to end by itself, which lets git remove its lock files */
const STOP_GRACE_MS = 2_000;
/** Longest that a timer can wait */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Most that is read of any other answer */
const MAX_OUTPUT = 1024 * 1024;

/**
 * The environment of every call to git here. Nothing asks at the terminal. An askpass
 * program that is set can give the sign-in, as a credential helper can: one that waits
 * for a person ends with the call's time limit.
 */
function saveEnvironment(): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' };
}

export interface GitOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  /** Most that git may print. A call that prints more fails */
  maxBuffer?: number;
  timeoutMs?: number;
  /** Whether to read what git prints. A push has a hook that prints too (default true) */
  read?: boolean;
}

export interface GitAnswer {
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
export function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitAnswer> {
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
export async function git(cwd: string, args: string[], options?: GitOptions): Promise<string | null> {
  const { code, output } = await runGit(cwd, args, options);
  return code === 0 ? withoutLastBreak(output.toString('utf-8')) : null;
}

export function withoutLastBreak(text: string): string {
  return text.replace(/\r?\n$/, '');
}
