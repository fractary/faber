/**
 * Runs command - Query FABER run paths, and fetch the saves of runs
 *
 * This command provides access to run directory and file paths for scripts and tools.
 * It uses the SDK's centralized path definitions, ensuring consistency across all tools.
 *
 * All run files are stored in: .fractary/faber/runs/{run_id}/
 * - plan.json: The execution plan
 * - state.json: The workflow state
 *
 * A plan-scoped run ID (`{plan_id}-run-{run_suffix}`) resolves to its plan's
 * directory, where each run of the plan has its own state file:
 * .fractary/faber/runs/{plan_id}/state-{run_suffix}.json
 *
 * Active workflow tracking: .fractary/faber/runs/.active-run-id
 * - Contains the run ID of the currently active workflow in this worktree
 *
 * `runs fetch` brings the saves of runs from the code host: the git refs
 * refs/faber/runs/{run_id} of the remote `origin`
 */

import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import {
  FABER_RUNS_DIR,
  ACTIVE_RUN_ID_FILE,
  getRunsDir,
  getRunDir,
  getPlanPath,
  getStatePath,
  getActiveRunIdPath,
  findProjectRoot,
  RELATIVE_PATHS,
  RunFetchError,
  fetchRuns,
  listRemoteRuns,
  readPlainFile,
} from '@fractary/faber';
import type { RunFetchStatus, RunListStatus } from '@fractary/faber';

/** Resolve a run path with `resolve`, returning it absolute and relative to the project root */
function resolveRunPath(resolve: (projectRoot: string) => string): { absolute: string; relative: string } {
  const projectRoot = findProjectRoot();
  const absolute = resolve(projectRoot);
  return { absolute, relative: path.relative(projectRoot, absolute).split(path.sep).join('/') };
}

/** Longest time limit that can be given: a day */
const MAX_TIMEOUT_S = 86_400;
/** The time limit of `runs fetch` when none is given */
const FETCH_TIMEOUT_S = 120;

/** The time limit in milliseconds, or undefined when none is given. @throws Error when it is no whole number of seconds */
function timeLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = /^\d{1,6}$/.test(value) ? Number(value) : 0;
  if (seconds < 1 || seconds > MAX_TIMEOUT_S) throw new Error(`Invalid --timeout: "${value}" is not a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`);
  return seconds * 1000;
}

/** What `runs fetch` says of each run, for a person to read */
const FETCHED: Record<RunFetchStatus | RunListStatus, string> = {
  new: 'new here',
  moved: 'moved forward',
  same: 'already the same',
  kept_ahead: 'kept: this machine has saves that the code host lacks',
  kept_differs: 'kept: this machine has saves that the code host\'s do not continue',
  kept: 'kept: its ref here names no save, or git did not say how it stands to the code host\'s',
  not_on_remote: 'not on the code host',
  not_fetched: 'not fetched: its download from the code host failed',
  not_written: 'not written: git here did not write its ref, or what the code host has is no save',
  different: 'here, and not the same',
  not_here: 'not here',
};

export function createRunsCommand(): Command {
  const runsCmd = new Command('runs')
    .description('Query FABER run paths, and fetch the saves of runs');

  runsCmd
    .command('dir')
    .description('Show runs directory path or specific run directory')
    .argument('[run_id]', 'Run ID (optional - omit for base runs directory)')
    .option('--relative', 'Output relative path instead of absolute')
    .option('--json', 'Output as JSON')
    .action((runId: string | undefined, options) => {
      try {
        if (runId) {
          // Specific run directory
          const { absolute: absPath, relative: relPath } = resolveRunPath((root) => getRunDir(runId, root));

          if (options.json) {
            console.log(JSON.stringify({
              run_id: runId,
              absolute: absPath,
              relative: relPath,
            }, null, 2));
          } else {
            console.log(options.relative ? relPath : absPath);
          }
        } else {
          // Base runs directory
          const absPath = getRunsDir();

          if (options.json) {
            console.log(JSON.stringify({
              absolute: absPath,
              relative: FABER_RUNS_DIR,
            }, null, 2));
          } else {
            console.log(options.relative ? FABER_RUNS_DIR : absPath);
          }
        }
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    });

  runsCmd
    .command('plan-path')
    .description('Show plan file path for a run')
    .argument('<run_id>', 'Run ID')
    .option('--relative', 'Output relative path instead of absolute')
    .option('--json', 'Output as JSON')
    .action((runId: string, options) => {
      try {
        const { absolute: absPath, relative: relPath } = resolveRunPath((root) => getPlanPath(runId, root));

        if (options.json) {
          console.log(JSON.stringify({
            run_id: runId,
            absolute: absPath,
            relative: relPath,
          }, null, 2));
        } else {
          console.log(options.relative ? relPath : absPath);
        }
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    });

  runsCmd
    .command('state-path')
    .description('Show state file path for a run')
    .argument('<run_id>', 'Run ID')
    .option('--relative', 'Output relative path instead of absolute')
    .option('--json', 'Output as JSON')
    .action((runId: string, options) => {
      try {
        const { absolute: absPath, relative: relPath } = resolveRunPath((root) => getStatePath(runId, root));

        if (options.json) {
          console.log(JSON.stringify({
            run_id: runId,
            absolute: absPath,
            relative: relPath,
          }, null, 2));
        } else {
          console.log(options.relative ? relPath : absPath);
        }
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    });

  runsCmd
    .command('fetch')
    .description('Bring the saves of runs from the remote origin. Nothing here is replaced')
    .argument('[run_ids...]', 'Run IDs (optional - omit for every run)')
    .option('--list', 'Only name the runs that the remote has, without a download')
    .option('--timeout <seconds>', `Longest that all of it may take (default ${FETCH_TIMEOUT_S}, and 30 with --list)`)
    .option('--json', 'Output as JSON')
    .action(async (runIds: string[], options: { list?: boolean; timeout?: string; json?: boolean }) => {
      try {
        const timeoutMs = timeLimit(options.timeout);
        const root = findProjectRoot();
        const runs: Array<{ run_id: string; status: RunFetchStatus | RunListStatus; timed_out?: true }> = options.list
          ? await listRemoteRuns(root, runIds, { timeoutMs })
          : await fetchRuns(root, runIds, { timeoutMs });
        if (options.json) {
          console.log(JSON.stringify({ runs }, null, 2));
        } else if (runs.length === 0) {
          console.log('The remote origin has no saves of runs');
        } else {
          const tooShort = `not fetched: its download did not end in time. All of it had ${options.timeout ?? FETCH_TIMEOUT_S} seconds: `
            + 'give more with --timeout <seconds>, or name this run alone, which gives it the whole limit';
          for (const { run_id: runId, status, timed_out: isTimedOut } of runs) {
            const text = options.list && status === 'same' ? 'here, and the same' : isTimedOut ? tooShort : FETCHED[status];
            console.log(`${runId}: ${text}`);
            if (status === 'kept_differs') {
              console.log(`  To take the code host's instead, delete the one here with \`git update-ref --no-deref -d refs/faber/runs/${runId}\`, and fetch the run again`);
            }
          }
        }
        if (runs.some(({ status }) => status === 'not_written' || status === 'not_fetched')) process.exit(1);
      } catch (error) {
        const isTooShort = error instanceof RunFetchError && error.reason === 'remote_timeout';
        const message = `${error instanceof Error ? error.message : String(error)}`
          + (isTooShort ? `. Give it more with --timeout <seconds>${options.list ? '' : '. A run that is named alone has the whole limit for its download'}` : '');
        if (options.json) {
          console.error(JSON.stringify({ status: 'error', error: { code: error instanceof RunFetchError ? error.reason : 'failed', message } }));
        } else {
          console.error(`Error: ${message}`);
        }
        process.exit(1);
      }
    });

  runsCmd
    .command('active-run-id-path')
    .description('Show active run ID file path')
    .option('--relative', 'Output relative path instead of absolute')
    .option('--json', 'Output as JSON')
    .action((options) => {
      try {
        const absPath = getActiveRunIdPath();

        if (options.json) {
          console.log(JSON.stringify({
            absolute: absPath,
            relative: ACTIVE_RUN_ID_FILE,
          }, null, 2));
        } else {
          console.log(options.relative ? ACTIVE_RUN_ID_FILE : absPath);
        }
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    });

  runsCmd
    .command('paths')
    .description('Show all path templates')
    .option('--json', 'Output as JSON')
    .action((options) => {
      if (options.json) {
        console.log(JSON.stringify(RELATIVE_PATHS, null, 2));
      } else {
        console.log('FABER Run Path Templates:');
        console.log(`  Runs Directory:     ${RELATIVE_PATHS.RUNS_DIR}`);
        console.log(`  Run Directory:      ${RELATIVE_PATHS.RUN_DIR_TEMPLATE}`);
        console.log(`  Plan File:          ${RELATIVE_PATHS.PLAN_PATH_TEMPLATE}`);
        console.log(`  State File:         ${RELATIVE_PATHS.STATE_PATH_TEMPLATE}`);
        console.log(`  Run State File:     ${RELATIVE_PATHS.RUN_STATE_PATH_TEMPLATE}`);
        console.log(`  Active Run ID File: ${RELATIVE_PATHS.ACTIVE_RUN_ID_FILE}`);
      }
    });

  runsCmd
    .command('verify-complete')
    .description('Verify that all phases and steps in a run are completed or skipped')
    .argument('<run_id>', 'Run ID to verify')
    .option('--json', 'Output as JSON')
    .action((runId: string, options) => {
      try {
        const statePath = getStatePath(runId);
        if (!fs.existsSync(statePath)) {
          console.error(`Error: State file not found: ${statePath}`);
          process.exit(2);
        }

        const state = JSON.parse(readPlainFile(statePath).toString('utf-8'));
        const pending: string[] = [];

        // Check each phase and its steps
        if (state.phases && typeof state.phases === 'object') {
          for (const [phaseName, phase] of Object.entries(state.phases) as [string, any][]) {
            if (phase.enabled === false) continue;

            if (phase.steps && typeof phase.steps === 'object') {
              for (const [stepId, step] of Object.entries(phase.steps) as [string, any][]) {
                const status = step.status || 'pending';
                if (status !== 'completed' && status !== 'success' && status !== 'skipped') {
                  pending.push(`${phaseName}:${stepId} (${status})`);
                }
              }
            } else {
              // Phase without steps — check phase-level status
              const phaseStatus = phase.status || 'pending';
              if (phaseStatus !== 'completed' && phaseStatus !== 'success' && phaseStatus !== 'skipped') {
                pending.push(`${phaseName} (${phaseStatus})`);
              }
            }
          }
        }

        const pass = pending.length === 0;

        if (options.json) {
          console.log(JSON.stringify({ pass, pending }, null, 2));
        } else if (pass) {
          console.log('✓ All phases and steps are completed');
        } else {
          console.log(`✗ ${pending.length} item(s) still pending:`);
          for (const item of pending) {
            console.log(`  - ${item}`);
          }
        }

        process.exit(pass ? 0 : 1);
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(2);
      }
    });

  return runsCmd;
}
