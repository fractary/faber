/**
 * @fractary/faber - Approver Name
 *
 * Whether a run's committed record may name who approved a step: the setting
 * `faber.runs.approver_name`, read from every place the project's config can be.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot, loadFaberPluginConfig } from '../config.js';
import { gitEnvironment } from './run-detail.js';

/** The project's config file, which `loadFaberPluginConfig` reads */
const CONFIG_FILE = path.join('.fractary', 'config.yaml');

/**
 * Whether the record of a run may name who approved a step. The config can be
 * untracked, so a linked worktree can lack the one that says no. One `false` is
 * enough, and so is a config that is there and cannot be read.
 * @param planRoot - Root that the run's plan belongs to
 * @param startDir - Directory that the command was started in
 */
export function mayNameApprover(planRoot: string, startDir: string): boolean {
  try {
    const roots = new Set([planRoot, findProjectRoot(startDir), ...mainCheckoutRoots(planRoot)]);
    return [...roots].every((root) => {
      const file = path.join(root, CONFIG_FILE);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return true;
      // A link to a config that is gone is not the same as no config
      fs.accessSync(file, fs.constants.R_OK);
      return loadFaberPluginConfig(root, { allowMissing: true }).runs?.approver_name !== false;
    });
  } catch {
    return false;
  }
}

/**
 * The same root in the repository's main checkout, and that checkout's own root,
 * when a root is in a linked worktree. It throws when git does not say where that is.
 */
export function mainCheckoutRoots(root: string): string[] {
  let top = path.resolve(root);
  while (!fs.existsSync(path.join(top, '.git'))) {
    if (top === path.dirname(top)) return [];
    top = path.dirname(top);
  }
  // The main checkout has a folder there. A linked worktree has a file, and so has a submodule
  if (fs.statSync(path.join(top, '.git')).isDirectory()) return [];
  const { status, stdout } = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: top, env: gitEnvironment(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
  });
  if (status !== 0) throw new Error('git does not say where the main checkout is');
  const commonDir = path.resolve(top, stdout.replace(/\r?\n$/, ''));
  if (path.basename(commonDir) !== '.git') return [];
  const main = path.dirname(commonDir);
  return [path.join(main, path.relative(top, path.resolve(root))), main];
}
