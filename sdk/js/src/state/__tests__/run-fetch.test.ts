/**
 * @fractary/faber - Run Fetch Tests
 *
 * The refs of runs come from the code host to this repository, and nothing here is
 * ever replaced. Two clones of one bare repository in the test's own folder stand for
 * two machines: no network is used.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fetchRuns, listRemoteRuns } from '../run-fetch.js';

const MARKER = 'purple-walrus';
const PREFIX = 'refs/faber/runs/';
const id = (n: number): string => `acme-widgets-${n}-run-2030-03-07T10-00-0${n}Z`;

describe('the refs of runs', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let dir: string;
  let remote: string;
  /** The machine that fetches */
  let here: string;
  /** The machine that made the runs */
  let there: string;

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const as = ['-c', 'user.name=x', '-c', 'user.email=x@acme.invalid'];

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-fetch-')));
    remote = path.join(dir, `${MARKER}-remote.git`);
    there = path.join(dir, 'there');
    here = path.join(dir, 'here');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dir, 'init', '-q', '-b', 'main', there);
    git(there, 'remote', 'add', 'origin', remote);
    git(there, ...as, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(there, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', `file://${remote}`, here);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Put a save on top of the one that a run's ref names in a repository */
  function save(repo: string, runId: string, text = 'x'): string {
    const before = spawnSync('git', ['rev-parse', '-q', '--verify', `${PREFIX}${runId}`], { cwd: repo, encoding: 'utf-8' }).stdout.trim();
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, encoding: 'utf-8' }).trim();
    const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\tplan.json\n`, encoding: 'utf-8' }).trim();
    const commit = git(repo, ...as, 'commit-tree', tree, ...(before ? ['-p', before] : []), '-p', 'HEAD', '-m', text);
    git(repo, 'update-ref', `${PREFIX}${runId}`, commit);
    return commit;
  }
  const push = (repo: string, ...ids: string[]): string => git(repo, 'push', '-q', 'origin', ...ids.map((each) => `${PREFIX}${each}:${PREFIX}${each}`));
  const ref = (repo: string, runId: string): string => spawnSync('git', ['rev-parse', '-q', '--verify', `${PREFIX}${runId}`], { cwd: repo, encoding: 'utf-8' }).stdout.trim();
  /** Everything but the refs of runs that a fetch could touch */
  const rest = (repo: string): string[] => [
    git(repo, 'for-each-ref', 'refs/heads', 'refs/tags', 'refs/remotes'), git(repo, 'rev-parse', 'HEAD'), git(repo, 'symbolic-ref', 'HEAD'),
    git(repo, 'ls-files', '-s'), git(repo, 'status', '--porcelain', '--ignored'), fs.readdirSync(repo).join(), String(fs.existsSync(path.join(repo, '.git', 'FETCH_HEAD'))),
  ];
  const thrown = (what: Promise<unknown>): Promise<unknown> => what.then(() => undefined, (error: unknown) => error);

  it('come without force and with nothing else, and each says what became of it', async () => {
    const [isNew, moved, same, ahead, differs] = [1, 2, 3, 4, 5].map(id);
    for (const each of [moved, same, ahead, differs]) save(there, each);
    push(there, moved, same, ahead, differs);
    git(here, 'fetch', '-q', 'origin', `${PREFIX}*:${PREFIX}*`);
    fs.rmSync(path.join(here, '.git', 'FETCH_HEAD'));
    save(there, isNew);
    save(there, moved);
    save(there, moved);
    save(there, differs, 'theirs');
    push(there, isNew, moved, differs);
    const ownAhead = save(here, ahead);
    const ownDiffers = save(here, differs, 'ours');
    // What the project has set for its own fetches, and a server that prints
    git(there, 'tag', 'v1', `${PREFIX}${isNew}`);
    git(there, 'push', '-q', 'origin', 'v1');
    git(here, 'config', 'remote.origin.fetch', '+refs/*:refs/*');
    git(here, 'config', 'remote.origin.tagOpt', '--tags');
    git(here, 'config', 'fetch.prune', 'true');
    git(here, 'config', 'fetch.pruneTags', 'true');
    git(here, 'config', 'remote.origin.uploadpack', `echo ${MARKER} >&2; git-upload-pack`);
    fs.writeFileSync(path.join(here, 'new.txt'), 'x');
    const before = rest(here);

    expect(await fetchRuns(here)).toEqual([
      { run_id: isNew, status: 'new' },
      { run_id: moved, status: 'moved' },
      { run_id: same, status: 'same' },
      { run_id: ahead, status: 'kept_ahead' },
      { run_id: differs, status: 'kept_differs' },
    ]);
    expect(rest(here)).toEqual(before);
    for (const each of [isNew, moved, same]) expect(ref(here, each)).toBe(ref(remote, each));
    expect([ref(here, ahead), ref(here, differs)]).toEqual([ownAhead, ownDiffers]);
    // The work comes with a save
    expect(git(here, 'log', '--format=%H', `${PREFIX}${isNew}`).split('\n')).toContain(git(there, 'rev-parse', 'HEAD'));

    expect((await fetchRuns(here)).map((each) => each.status)).toEqual(['same', 'same', 'same', 'kept_ahead', 'kept_differs']);
  });

  it('are only those that are named, when some are', async () => {
    for (const n of [1, 2]) save(there, id(n));
    push(there, id(1), id(2));
    const own = save(here, id(4));
    expect(await fetchRuns(here, [id(2), id(3), id(4), id(2)])).toEqual([
      { run_id: id(2), status: 'new' }, { run_id: id(3), status: 'not_on_remote' }, { run_id: id(4), status: 'kept_ahead' },
    ]);
    expect([ref(here, id(1)), ref(here, id(2)), ref(here, id(4))]).toEqual(['', ref(remote, id(2)), own]);
    for (const bad of ['../x', '*', 'acme-widgets-1', `Acme-run-2030-03-07T10-00-00Z`]) {
      expect(await thrown(fetchRuns(here, [id(1), bad]))).toMatchObject({ name: 'RunFetchError', reason: 'run_id_form' });
    }
    expect(ref(here, id(1))).toBe('');
  });

  it('are left alone when their name is no run ID', async () => {
    const names = ['README', 'acme-widgets-1', 'Acme_Widgets-run-2030-03-07T10-00-00Z', `deep/${id(1)}`];
    for (const name of names) git(there, 'push', '-q', 'origin', `HEAD:${PREFIX}${name}`);
    git(there, 'push', '-q', 'origin', `HEAD:refs/heads/${PREFIX}${id(2)}`);
    expect(await fetchRuns(here)).toEqual([]);
    expect(await listRemoteRuns(here)).toEqual([]);
    expect(git(here, 'for-each-ref', 'refs/faber')).toBe('');
  });

  it('stay as they are when they are no saves here, and so does the branch that one stands for', async () => {
    for (const n of [1, 2, 3, 4]) save(there, id(n));
    push(there, ...[1, 2, 3, 4].map(id));
    const folder = path.join(here, '.git', PREFIX);
    fs.mkdirSync(folder, { recursive: true });
    const contents = ['ref: refs/heads/main\n', 'ref: refs/heads/none\n', 'garbage\n', `${'1'.repeat(40)}\n`];
    contents.forEach((content, i) => fs.writeFileSync(path.join(folder, id(i + 1)), content));
    const before = rest(here);
    expect(await fetchRuns(here)).toEqual([1, 2, 3, 4].map((n) => ({ run_id: id(n), status: 'kept' })));
    expect(contents.map((_content, i) => fs.readFileSync(path.join(folder, id(i + 1)), 'utf-8'))).toEqual(contents);
    expect(rest(here)).toEqual(before);
  });

  it('say so when the remote lacks them and the ref here is no save', async () => {
    const folder = path.join(here, '.git', PREFIX);
    fs.mkdirSync(folder, { recursive: true });
    const contents = ['ref: refs/heads/main\n', 'ref: refs/heads/none\n', 'garbage\n', `${'1'.repeat(40)}\n`];
    contents.forEach((content, i) => fs.writeFileSync(path.join(folder, id(i + 1)), content));
    expect(await fetchRuns(here, [1, 2, 3, 4, 5].map(id))).toEqual([
      ...[1, 2, 3, 4].map((n) => ({ run_id: id(n), status: 'kept' })), { run_id: id(5), status: 'not_on_remote' },
    ]);
    // With a run there, each is here and is not the same
    for (const n of [1, 2, 3, 4, 5]) save(there, id(n));
    push(there, ...[1, 2, 3, 4, 5].map(id));
    expect((await listRemoteRuns(here)).map((each) => each.status)).toEqual(['different', 'different', 'different', 'different', 'not_here']);
    expect(contents.map((_content, i) => fs.readFileSync(path.join(folder, id(i + 1)), 'utf-8'))).toEqual(contents);
  });

  it('come also when the remote cannot give one of them, which says so', async () => {
    for (const n of [1, 2, 3]) save(there, id(n), `plan ${n}`);
    push(there, ...[1, 2, 3].map(id));
    git(remote, 'repack', '-adq');
    const broken = git(remote, 'rev-parse', `${PREFIX}${id(2)}^{tree}`);
    for (const name of fs.readdirSync(path.join(remote, 'objects', 'pack'))) {
      const file = path.join(remote, 'objects', 'pack', name);
      if (!name.endsWith('.pack')) continue;
      const content = fs.readFileSync(file);
      for (const other of fs.readdirSync(path.dirname(file))) fs.rmSync(path.join(path.dirname(file), other), { force: true });
      execFileSync('git', ['unpack-objects', '-q'], { cwd: remote, input: content });
    }
    fs.rmSync(path.join(remote, 'objects', broken.slice(0, 2), broken.slice(2)), { force: true });
    const before = rest(here);
    const expected = [{ run_id: id(1), status: 'new' }, { run_id: id(2), status: 'not_fetched' }, { run_id: id(3), status: 'new' }];
    expect(await fetchRuns(here)).toEqual(expected);
    expect([1, 2, 3].map((n) => ref(here, id(n)))).toEqual([ref(remote, id(1)), '', ref(remote, id(3))]);
    expect(rest(here)).toEqual(before);
    expect((await fetchRuns(here)).map((each) => each.status)).toEqual(['same', 'not_fetched', 'same']);
  });

  it('are not written when git here refuses, or when the remote names something that is no save', async () => {
    save(there, id(1));
    push(there, id(1));
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: remote, input: 'x', encoding: 'utf-8' }).trim();
    git(remote, 'update-ref', `${PREFIX}${id(2)}`, blob);
    // Only what would write a run's ref: newer versions of git run this hook for a download that writes none, too
    fs.writeFileSync(path.join(here, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\nif grep -q ' ${PREFIX}'; then exit 1; fi\nexit 0\n`, { mode: 0o755 });
    expect(await fetchRuns(here)).toEqual([{ run_id: id(1), status: 'not_written' }, { run_id: id(2), status: 'not_written' }]);
    fs.rmSync(path.join(here, '.git', 'hooks', 'reference-transaction'));
    expect(await fetchRuns(here)).toEqual([{ run_id: id(1), status: 'new' }, { run_id: id(2), status: 'not_written' }]);
    expect(ref(here, id(2))).toBe('');
  });

  it('keep a save that a runner here makes while they are fetched', async () => {
    save(there, id(1));
    push(there, id(1));
    git(here, 'fetch', '-q', 'origin', `${PREFIX}*:${PREFIX}*`);
    save(there, id(1), 'theirs');
    push(there, id(1));
    const own = git(here, ...as, 'commit-tree', `${PREFIX}${id(1)}^{tree}`, '-p', `${PREFIX}${id(1)}`, '-m', 'ours');
    // The second call to the remote is the download
    git(here, 'config', 'remote.origin.uploadpack',
      `echo x >> '${dir}/calls'; [ $(wc -l < '${dir}/calls') = 2 ] && git --git-dir='${here}/.git' update-ref ${PREFIX}${id(1)} ${own}; git-upload-pack`);
    expect(await fetchRuns(here)).toEqual([{ run_id: id(1), status: 'kept_differs' }]);
    expect(ref(here, id(1))).toBe(own);
  });

  it('come whole to a clone that has only a part of the repository', async () => {
    save(there, id(1), 'the plan');
    push(there, id(1));
    git(remote, 'config', 'uploadpack.allowFilter', 'true');
    for (const [name, option] of [['shallow', '--depth=1'], ['partial', '--filter=blob:none']]) {
      const clone = path.join(dir, name);
      git(dir, 'clone', '-q', option, `file://${remote}`, clone);
      expect(await fetchRuns(clone)).toEqual([{ run_id: id(1), status: 'new' }]);
      fs.renameSync(remote, `${remote}.gone`);
      expect(git(clone, 'show', `${PREFIX}${id(1)}:plan.json`)).toBe('the plan');
      fs.renameSync(`${remote}.gone`, remote);
    }
  });

  it('are listed without a download, and with where each stands here', async () => {
    for (const n of [1, 2, 3]) save(there, id(n));
    push(there, ...[1, 2, 3].map(id));
    git(here, 'fetch', '-q', 'origin', ...[1, 2].map((n) => `${PREFIX}${id(n)}:${PREFIX}${id(n)}`));
    save(there, id(2));
    push(there, id(2));
    save(here, id(4));
    const all = (): string[] => [git(here, 'count-objects', '-v'), git(here, 'for-each-ref'), ...rest(here)];
    const before = all();
    expect(await listRemoteRuns(here)).toEqual([
      { run_id: id(1), status: 'same' }, { run_id: id(2), status: 'different' }, { run_id: id(3), status: 'not_here' },
    ]);
    expect(await listRemoteRuns(here, [id(3), id(4)])).toEqual([{ run_id: id(3), status: 'not_here' }, { run_id: id(4), status: 'not_on_remote' }]);
    expect(all()).toEqual(before);
  });

  it.each<[string, string, () => string]>([
    ['there is no repository', 'no_repository', (): string => {
      fs.mkdirSync(path.join(dir, 'none'));
      return path.join(dir, 'none');
    }],
    ['there is no remote, but a folder of its name', 'no_remote', (): string => {
      git(here, 'remote', 'remove', 'origin');
      git(here, 'init', '-q', '--bare', 'origin');
      return here;
    }],
    ['the remote is gone', 'remote_failed', (): string => {
      fs.renameSync(remote, `${remote}.gone`);
      return here;
    }],
    ['the address is none', 'remote_failed', (): string => {
      git(here, 'remote', 'set-url', 'origin', `https://user:${MARKER}@localhost:1/x.git`);
      return here;
    }],
  ])('are not known when %s, and one sentence says so', async (_label, reason, prepare) => {
    const cwd = prepare();
    for (const ask of [fetchRuns, listRemoteRuns]) {
      const error = await thrown(ask(cwd));
      expect(error).toMatchObject({ name: 'RunFetchError', reason });
      for (const text of [MARKER, dir, 'localhost', 'fatal']) expect((error as Error).message).not.toContain(text);
    }
  });

  it('are fetched one by one when the download of all of them hangs', async () => {
    const all = [1, 2, 3, 4].map(id);
    for (const each of all) save(there, each);
    push(there, ...all);
    git(here, 'config', 'remote.origin.uploadpack', `echo x >> '${dir}/calls'; [ $(wc -l < '${dir}/calls') = 2 ] && exec sleep 60; git-upload-pack`);
    expect(await fetchRuns(here, [], { timeoutMs: 12_000 })).toEqual(all.map((each) => ({ run_id: each, status: 'new' })));
  }, 30_000);

  it('have the limit together: all of them the half of it, and one that is asked for by itself all that is left', async () => {
    for (const n of [1, 2]) save(there, id(n));
    push(there, id(1), id(2));
    const slow = (): void => {
      fs.rmSync(path.join(dir, 'calls'), { force: true });
      git(here, 'config', 'remote.origin.uploadpack', `echo x >> '${dir}/calls'; [ $(wc -l < '${dir}/calls') -gt 1 ] && sleep 3; git-upload-pack`);
    };
    slow();
    const started = Date.now();
    expect(await fetchRuns(here, [], { timeoutMs: 4_000 })).toEqual([1, 2].map((n) => ({ run_id: id(n), status: 'not_fetched', timed_out: true })));
    expect(Date.now() - started).toBeLessThan(7_000);
    slow();
    expect(await fetchRuns(here, [id(1)], { timeoutMs: 8_000 })).toEqual([{ run_id: id(1), status: 'new' }]);
    git(here, 'update-ref', '-d', `${PREFIX}${id(1)}`);
    slow();
    expect(await fetchRuns(here, [], { timeoutMs: 12_000 })).toEqual([1, 2].map((n) => ({ run_id: id(n), status: 'new' })));
  }, 40_000);

  it('are not asked for any more once the remote has failed three times in a row', async () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
    for (const each of all) save(there, each);
    push(there, ...all);
    const calls = (): number => fs.readFileSync(path.join(dir, 'calls'), 'utf-8').trim().split('\n').length;
    const fail = (when: string): void => {
      fs.rmSync(path.join(dir, 'calls'), { force: true });
      git(here, 'config', 'remote.origin.uploadpack', `echo x >> '${dir}/calls'; n=$(wc -l < '${dir}/calls'); [ ${when} ] && exit 1; git-upload-pack`);
    };
    fail('$n -gt 1');
    expect(await fetchRuns(here)).toEqual(all.map((each) => ({ run_id: each, status: 'not_fetched' })));
    // The listing, the download of all, and three single ones
    expect(calls()).toBe(5);
    // One that comes between them shows that the remote is there
    fail('$n -gt 1 -a $n -ne 5');
    expect((await fetchRuns(here)).map(({ status }) => status)).toEqual(['not_fetched', 'not_fetched', 'new', ...Array<string>(5).fill('not_fetched')]);
    expect(calls()).toBe(8);
  });

  it('are asked for once when it is only one', async () => {
    save(there, id(1));
    push(there, id(1));
    git(here, 'config', 'remote.origin.uploadpack', `echo x >> '${dir}/calls'; [ $(wc -l < '${dir}/calls') -gt 1 ] && exit 1; git-upload-pack`);
    expect(await fetchRuns(here)).toEqual([{ run_id: id(1), status: 'not_fetched' }]);
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf-8')).toBe('x\nx\n');
  });

  it.each([['listing', 1], ['download', 2], ['download of one of them', 3]])('do not hold the command when the remote hangs in the %s, and leave no process behind', async (_label, call) => {
    for (const n of [1, 2]) save(there, id(n));
    push(there, id(1), id(2));
    git(here, 'config', 'remote.origin.uploadpack',
      `echo $$ >> '${dir}/pids'; [ $(wc -l < '${dir}/pids') -ge ${call} ] && exec sleep 60; [ ${call} = 3 ] && [ $(wc -l < '${dir}/pids') = 2 ] && exit 1; git-upload-pack`);
    const started = Date.now();
    const fetched = fetchRuns(here, [], { timeoutMs: 4_000 });
    if (call === 1) expect(await thrown(fetched)).toMatchObject({ reason: 'remote_timeout' });
    // The remote did answer: each run says for itself that it is not here
    else expect(await fetched).toEqual([1, 2].map((n) => ({ run_id: id(n), status: 'not_fetched', timed_out: true })));
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(ref(here, id(1))).toBe('');
    const pid = Number(fs.readFileSync(path.join(dir, 'pids'), 'utf-8').trim().split('\n').at(-1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).stdout.trim()).toMatch(/^(Z.*)?$/);
  }, 30_000);
});
