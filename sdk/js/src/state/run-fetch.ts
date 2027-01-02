/**
 * @fractary/faber - Run Fetch
 *
 * Brings the refs of runs from the remote `origin` into this repository, and names the
 * runs it has. Only refs under `refs/faber/runs/` are written, and only forward: a ref
 * here with a save that the remote's does not continue stays as it is, and nothing can
 * change that. No branch, tag, index or working tree is touched.
 *
 * What git prints is not read but for the listing of the remote. The download names no
 * ref to write, so that no setting of the project for its own fetches can write one.
 * When the download of all runs fails, or takes more than its part of the time, each is
 * downloaded by itself: one that is damaged does not hold the others up. A remote that
 * fails several times in a row is not asked any more: a sign-in that fails again and again
 * can lock an account. Each ref is moved by itself, from the save it was seen at.
 */

import { git, runGit } from './run-git.js';
import { ASK_TIMEOUT_MS, PUSH_TIMEOUT_MS, RUN_REF_PREFIX, RUN_SAVE_REMOTE, NotSaved, RunRef, canNameRef, saverEnvironment } from './run-ref.js';
import { FACT_FORMS } from './run-facts.js';

/** Most that is read of a listing: some hundred thousand runs */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;
/** Part of the time that the listing of the remote's runs may take */
const SHARE_OF_LISTING = 1 / 4;
/** Part of the time that the download of all runs may take. The rest is for single ones */
const SHARE_OF_ALL = 1 / 2;
/** Part of the time that the download of one of them may take */
const SHARE_OF_ONE = 1 / 8;
/** After so many single downloads in a row that failed, the remote counts as gone */
const MAX_FAILURES = 3;

/** What became of a run's ref here */
export type RunFetchStatus =
  /** It was not here, and is now */
  | 'new'
  /** The remote's continues the one that was here, which moved to it */
  | 'moved'
  | 'same'
  /** Kept: it has saves that the remote lacks, and all of the remote's */
  | 'kept_ahead'
  /** Kept: it has saves that the remote's does not continue */
  | 'kept_differs'
  /** Kept: it names no save, stands for another ref, or git did not say how the two stand to each other */
  | 'kept'
  /** The remote has no such run, and neither has this repository */
  | 'not_on_remote'
  /** Git here did not write it, or what the remote has under the name is no save */
  | 'not_written'
  /** The remote has it, and its download failed, did not end in time, or was not tried after others that failed */
  | 'not_fetched';

/** How the remote's ref of a run stands to the one here */
export type RunListStatus = 'same' | 'different' | 'not_here' | 'not_on_remote';

export interface FetchedRun {
  run_id: string;
  status: RunFetchStatus;
  /** With `not_fetched`: the time was too short for its download */
  timed_out?: true;
}

export interface ListedRun {
  run_id: string;
  status: RunListStatus;
}

export interface RunFetchOptions {
  /** Longest that all of it may take, in milliseconds: the question to the remote, and then the downloads (default 120000, and 30000 for a listing) */
  timeoutMs?: number;
}

/** Why nothing is known of the remote's runs */
export type RunFetchProblem = 'run_id_form' | 'no_repository' | 'no_remote' | 'remote_failed' | 'remote_timeout';

const SENTENCES: Record<Exclude<RunFetchProblem, 'run_id_form'>, string> = {
  no_repository: 'This is no git repository, or git cannot be run here',
  no_remote: `The repository has no remote ${RUN_SAVE_REMOTE}`,
  remote_failed: `The remote ${RUN_SAVE_REMOTE} did not answer: it cannot be reached, or the sign-in failed`,
  remote_timeout: `The remote ${RUN_SAVE_REMOTE} did not answer in time`,
};

/** The remote's runs could not be asked for. The message quotes nothing that git printed */
export class RunFetchError extends Error {
  constructor(readonly reason: RunFetchProblem, message: string) {
    super(message);
    this.name = 'RunFetchError';
  }
}

const problem = (reason: keyof typeof SENTENCES): RunFetchError => new RunFetchError(reason, SENTENCES[reason]);

/** The run that a full ref name is of, if it is of one */
function runOf(ref: string | undefined): string | undefined {
  const runId = ref?.startsWith(RUN_REF_PREFIX) ? ref.slice(RUN_REF_PREFIX.length) : '';
  return canNameRef(runId) ? runId : undefined;
}

/** The newest save of each run on the remote, without a download. @throws RunFetchError */
async function listRemote(cwd: string, runIds: string[], timeoutMs: number): Promise<Map<string, string>> {
  const bad = runIds.find((runId) => !canNameRef(runId));
  if (bad !== undefined) throw new RunFetchError('run_id_form', `Invalid run ID: ${bad} (expected {plan_id}-run-{timestamp})`);
  if (await git(cwd, ['rev-parse', '--git-dir']) === null) throw problem('no_repository');
  // Without the remote, git would take the name for a folder
  if (await git(cwd, ['remote', 'get-url', RUN_SAVE_REMOTE]) === null) throw problem('no_remote');
  const listing = await runGit(cwd, ['ls-remote', '--refs', '--', RUN_SAVE_REMOTE, `${RUN_REF_PREFIX}*`],
    { timeoutMs, maxBuffer: MAX_LISTING_BYTES });
  if (listing.code !== 0) throw problem(listing.timedOut ? 'remote_timeout' : 'remote_failed');
  const there = new Map<string, string>();
  for (const line of listing.output.toString('utf-8').split('\n')) {
    const [save, ref] = line.split('\t');
    const runId = runOf(ref);
    if (runId !== undefined && FACT_FORMS.commit.test(save)) there.set(runId, save);
  }
  return there;
}

/** What each run's ref here names. One that is broken is missing, and one that stands for another ref names nothing */
async function listHere(cwd: string): Promise<Map<string, string | undefined>> {
  const here = new Map<string, string | undefined>();
  const listing = await git(cwd, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', RUN_REF_PREFIX], { maxBuffer: MAX_LISTING_BYTES });
  for (const line of (listing ?? '').split('\n')) {
    const [ref, save, other] = line.split('\t');
    const runId = runOf(ref);
    if (runId !== undefined) here.set(runId, other ? undefined : save);
  }
  return here;
}

/** What gives the refs of runs in the repository of a directory, which is looked for once. @throws RunFetchError */
function refsIn(workingDirectory: string): (runId: string) => Promise<RunRef> {
  let repo: RunRef | undefined;
  return async (runId) => {
    if (repo) return repo.of(runId);
    const first = new RunRef(runId, workingDirectory);
    try {
      await first.find();
    } catch {
      throw problem('no_repository');
    }
    return (repo = first);
  };
}

/** The runs that are asked for, each once: those that are named, or all that the remote has */
function chosen(there: Map<string, string>, runIds: string[]): string[] {
  return runIds.length > 0 ? [...new Set(runIds)] : [...there.keys()].sort();
}

/**
 * Name the runs that the remote `origin` has, and how each stands to this repository.
 * Nothing is downloaded and nothing is written.
 * @param runIds - Only these. All when there are none
 * @throws RunFetchError when the remote's runs are not known
 */
export async function listRemoteRuns(workingDirectory: string, runIds: string[] = [], options: RunFetchOptions = {}): Promise<ListedRun[]> {
  const there = await listRemote(workingDirectory, runIds, options.timeoutMs ?? ASK_TIMEOUT_MS);
  const here = await listHere(workingDirectory);
  const refOf = refsIn(workingDirectory);
  const runs: ListedRun[] = [];
  for (const runId of chosen(there, runIds)) {
    const save = there.get(runId);
    let status: RunListStatus;
    if (save === undefined) status = 'not_on_remote';
    else if (here.has(runId)) status = here.get(runId) === save ? 'same' : 'different';
    else status = (await refOf(runId)).hasFile ? 'different' : 'not_here';
    runs.push({ run_id: runId, status });
  }
  return runs;
}

/** How two saves that are both here stand to each other. Undefined when git does not say, as for one that is not here */
async function relation(ref: RunRef, here: string, there: string): Promise<'same' | 'older' | 'newer' | 'apart' | undefined> {
  if (here === there) return 'same';
  const isIn = async (one: string, other: string): Promise<number | null> => (await ref.run(['merge-base', '--is-ancestor', one, other])).code;
  const older = await isIn(here, there);
  if (older === 0) return 'older';
  const newer = await isIn(there, here);
  if (newer === 0) return 'newer';
  return older === 1 && newer === 1 ? 'apart' : undefined;
}

const KEPT = { same: 'same', newer: 'kept_ahead', apart: 'kept_differs' } as const;

/** What the run's ref here names: a save, nothing (null), or something that is no save (undefined) */
async function readHere(ref: RunRef): Promise<string | null | undefined> {
  try {
    return await ref.read();
  } catch (error) {
    if (error instanceof NotSaved) return undefined;
    throw error;
  }
}

/** Move the ref of a run to a save that was downloaded, when that loses none that is here */
async function moveRef(ref: RunRef, there: string): Promise<RunFetchStatus> {
  let here = await readHere(ref);
  // Something else than a commit could take the place of a ref that is not there
  const commit = await ref.run(['rev-parse', '-q', '--verify', `${there}^{commit}`]);
  const isSave = commit.code === 0 && commit.output.toString('utf-8').trim() === there;
  for (let tries = 0; tries < 2; tries++) {
    if (here === undefined) return 'kept';
    if (!isSave) return here === null ? 'not_written' : 'kept';
    if (here !== null) {
      const stands = await relation(ref, here, there);
      if (stands !== 'older') return stands ? KEPT[stands] : 'kept';
    }
    const moved = await ref.run(['update-ref', '--no-deref', ref.name, there, here ?? '0'.repeat(there.length)], { env: saverEnvironment() });
    // A hook can keep git until the limit after the ref has moved
    const now = moved.code === 0 ? there : await readHere(ref);
    if (now === there) return here === null ? 'new' : 'moved';
    if (now === here) return 'not_written';
    // A runner here saved the run meanwhile
    here = now;
  }
  return 'kept';
}

/** Download the saves of runs, with the work they stand on. No ref is written. @returns Whether all of them are here, and if not, whether the time was too short */
async function download(cwd: string, refs: RunRef[], timeoutMs: number): Promise<'here' | 'failed' | 'timed_out'> {
  if (timeoutMs <= 0) return 'timed_out';
  // No place to write to, neither here nor in the project's settings, and every file of the saves,
  // also in a clone that leaves files out. What is downloaded stays when nothing names it yet
  const { code, timedOut } = await runGit(cwd, [
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', `remote.${RUN_SAVE_REMOTE}.followRemoteHEAD=never`,
    'fetch', '--quiet', '--no-tags', '--no-prune', '--no-write-fetch-head', '--recurse-submodules=no', '--no-filter', '--refmap=', '--stdin', RUN_SAVE_REMOTE,
  ], { input: refs.map((ref) => `${ref.name}\n`).join(''), timeoutMs });
  if (code === 0) return 'here';
  return timedOut ? 'timed_out' : 'failed';
}

/**
 * Bring the refs of runs from the remote `origin`, each with its saves and the work they
 * stand on.
 * @param runIds - Only these. All when there are none
 * @returns What became of each
 * @throws RunFetchError when the remote's runs are not known. No ref is changed then
 */
export async function fetchRuns(workingDirectory: string, runIds: string[] = [], options: RunFetchOptions = {}): Promise<FetchedRun[]> {
  const limit = options.timeoutMs ?? PUSH_TIMEOUT_MS;
  const deadline = Date.now() + limit;
  const there = await listRemote(workingDirectory, runIds, limit * SHARE_OF_LISTING);
  const here = await listHere(workingDirectory);
  const statuses = new Map<string, RunFetchStatus>();
  const timedOut = new Set<string>();
  const wanted: Array<{ ref: RunRef; save: string }> = [];
  const refOf = refsIn(workingDirectory);
  for (const runId of chosen(there, runIds)) {
    const save = there.get(runId);
    if (save === undefined) {
      const own = await readHere(await refOf(runId));
      statuses.set(runId, own === undefined ? 'kept' : own === null ? 'not_on_remote' : 'kept_ahead');
      continue;
    }
    if (here.get(runId) === save) {
      statuses.set(runId, 'same');
      continue;
    }
    const ref = await refOf(runId);
    const own = await readHere(ref);
    if (own === undefined) statuses.set(runId, 'kept');
    else if (own !== null && await relation(ref, own, save) === 'newer') statuses.set(runId, 'kept_ahead');
    else wanted.push({ ref, save });
    // Its place among the others
    if (!statuses.has(runId)) statuses.set(runId, 'not_written');
  }
  const isOne = wanted.length === 1;
  const left = (most: number): number => Math.min(most, deadline - Date.now());
  /** How the last download ended. A run that is not tried any more shares the fate of the one before it */
  let last = wanted.length === 0 ? undefined : await download(workingDirectory, wanted.map(({ ref }) => ref), left(isOne ? limit : limit * SHARE_OF_ALL));
  const isHere = last === 'here';
  let failures = isOne ? MAX_FAILURES : 0;
  for (const { ref, save } of wanted) {
    if (!isHere && failures < MAX_FAILURES) last = await download(workingDirectory, [ref], left(limit * SHARE_OF_ONE));
    failures = last === 'here' ? 0 : failures + 1;
    if (last === 'timed_out') timedOut.add(ref.runId);
    statuses.set(ref.runId, last === 'here' ? await moveRef(ref, save) : 'not_fetched');
  }
  return [...statuses].map(([runId, status]) => ({ run_id: runId, status, ...(timedOut.has(runId) && { timed_out: true as const }) }));
}
