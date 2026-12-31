/**
 * The branch workflow-plan records in a plan is the one the work happens on
 *
 * Runs the real command in a temporary repository. The code host is mocked:
 * the repo client and the label helpers.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { getPlanPath } from '@fractary/faber';

const createWorktree = jest.fn<(options: { workId: string }) => Promise<{ absolute_path: string }>>();

jest.unstable_mockModule('../../../lib/repo-client.js', () => ({
  RepoClient: {
    create: async () => ({
      fetchIssues: async (ids: string[]) => ids.map((id) => ({
        id,
        number: Number(id),
        title: 'Add an export button',
        description: '',
        labels: [],
        url: `https://github.com/acme/widgets/issues/${id}`,
        state: 'open',
      })),
      createWorktree,
      updateIssue: async () => undefined,
    }),
  },
}));
jest.unstable_mockModule('../../../utils/labels.js', () => ({
  labelExists: async () => true,
  createLabel: async () => undefined,
}));

// Loaded after the mocks are set: ES module imports are not hoisted below them
const { createPlanCommand } = await import('../index.js');

const WORKFLOW = {
  id: 'simple',
  phases: { build: { steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] } },
};

describe('the branch workflow-plan records', () => {
  const originalCwd = process.cwd();
  let temp: string;
  let root: string;
  let log: jest.SpiedFunction<typeof console.log>;

  function git(...args: string[]): string {
    // The machine's own git settings stay out of the test: a fixed identity, no signing
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
    return execFileSync('git', [...identity, ...args], { cwd: root, encoding: 'utf-8' }).trim();
  }

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-plan-branch-')));
    root = path.join(temp, 'repo');
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'simple.json'), JSON.stringify(WORKFLOW));
    fs.writeFileSync(
      path.join(root, '.fractary', 'config.yaml'),
      'version: "2.0"\ngithub:\n  organization: acme\n  project: widgets\n'
    );
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    git('add', '-A');
    git('commit', '-q', '-m', 'Start');
    process.chdir(root);

    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    fs.rmSync(temp, { recursive: true, force: true });
  });

  /** Plan work item 7, and return the branch in the plan and in the command's output */
  async function plan(planRoot: string, ...flags: string[]) {
    await createPlanCommand().parseAsync(
      ['7', '--workflow', 'simple', '--skip-confirm', '--json', ...flags],
      { from: 'user' }
    );
    const output = JSON.parse(String(log.mock.calls[log.mock.calls.length - 1][0]));
    expect(output.results[0].error).toBeUndefined();
    const written = JSON.parse(fs.readFileSync(getPlanPath('acme-widgets-7', planRoot), 'utf-8'));
    return { recorded: written.items[0].branch, reported: output.results[0].branch };
  }

  it('is the feature branch it created', async () => {
    const { recorded, reported } = await plan(root);

    expect(recorded).toEqual({ name: 'feature/7', status: 'new' });
    expect(reported).toBe('feature/7');
    expect(git('branch', '--list', recorded.name)).toContain('feature/7');
  });

  it('is the worktree\'s feature branch when it created a worktree', async () => {
    const worktree = path.join(temp, 'worktree');
    createWorktree.mockImplementation(async ({ workId }) => {
      git('worktree', 'add', '-q', '-b', `feature/${workId}`, worktree);
      return { absolute_path: worktree };
    });

    const { recorded } = await plan(worktree, '--worktree', '--no-branch');

    expect(recorded).toEqual({ name: 'feature/7', status: 'new' });
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: worktree, encoding: 'utf-8' }).trim()).toBe(recorded.name);
  });

  it('is the checked-out branch with --no-branch', async () => {
    git('checkout', '-q', '-b', 'topic/export');

    const { recorded, reported } = await plan(root, '--no-branch');

    expect(recorded).toEqual({ name: 'topic/export', status: 'ready' });
    expect(reported).toBe('topic/export');
    expect(git('branch', '--list', 'feature/7')).toBe('');
  });

  it('is left out with --no-branch when no branch is checked out', async () => {
    git('checkout', '-q', '--detach');

    const { recorded, reported } = await plan(root, '--no-branch');

    expect(recorded).toBeUndefined();
    expect(reported).toBe('');
  });
});
