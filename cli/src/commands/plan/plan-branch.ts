/**
 * The branch a plan records
 */

import { execFileSync } from 'child_process';

/** A plan item's branch: `new` when workflow-plan creates it, `ready` when it was checked out already */
export interface PlanBranch {
  name: string;
  status: 'new' | 'ready';
}

/**
 * Get the branch checked out in a directory
 * @returns The branch's name, or undefined for a detached HEAD or outside a repository
 */
export function getCheckedOutBranch(directory: string): string | undefined {
  try {
    const name = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Get the branch to record in a work item's plan
 * @param issueNumber - The work item's number
 * @param created - Whether workflow-plan creates a branch or a worktree for the work item
 * @param root - The root the plan is written to
 * @returns The created branch, else the branch checked out in root, else undefined
 */
export function getPlanBranch(issueNumber: number, created: boolean, root: string): PlanBranch | undefined {
  if (created) {
    return { name: `feature/${issueNumber}`, status: 'new' };
  }
  const name = getCheckedOutBranch(root);
  return name ? { name, status: 'ready' } : undefined;
}
