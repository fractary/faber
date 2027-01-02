/**
 * Workflow commands - FABER workflow management
 *
 * Provides run-inspect, workflow-create, workflow-update, workflow-inspect,
 * workflow-resolve, workflow-debug, workflow-execute, and workflow-batch-plan commands.
 *
 * NOTE: workflow-run, workflow-resume, workflow-pause, and workflow-batch-run
 * have been removed. Workflow execution should go through the
 * fractary-faber-workflow-run skill, not the CLI.
 */

import { existsSync, statSync } from 'fs';
import os from 'os';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  FaberWorkflow,
  StateManager,
  createWorkflow,
  updateWorkflow,
  inspectWorkflow,
  debugWorkflow,
  listWorkflows,
  WorkflowResolver,
  ExecutorRegistry,
  WorkflowExecutor,
  toExecutorWorkflow,
  PLAN_ID_PATTERN,
  RUN_PHASES,
  findPlanFault,
  isRunPlace,
  RunStateStore,
  parseRunId,
  getPlanPath,
  getRunsDir,
  getStatePath,
  getPlanRoot,
  findProjectRoot,
  mayNameApprover,
  readDetailArchive,
  readPlainFile,
  readRunSave,
  restoreRun,
  resumeCommand,
  RunNotStartedError,
} from '@fractary/faber';
import type { RunDetailArchiveOutcome, RunRestoreOutcome, RunSaveErrorCode, RunState, SavedPlan } from '@fractary/faber';
import { parsePositiveInteger } from '../../utils/validation.js';
import { getCliVersion } from '../../lib/version.js';

/**
 * Create the run-inspect command
/**
 * Create the run-inspect command
 */
export function createStatusCommand(): Command {
  return new Command('run-inspect')
    .description('Show workflow run status')
    .option('--run-id <id>', 'Run ID to check ({plan_id}-run-{timestamp})')
    .option('--work-id <id>', 'Work item ID to check')
    .option('--workflow-id <id>', 'Workflow ID to check')
    .option('--verbose', 'Show detailed status')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const stateManager = new StateManager();

        if (options.runId) {
          // Status for one run, started by workflow-execute or the workflow-run skill
          const statePath = getStatePath(options.runId);
          let content: string;
          try {
            content = readPlainFile(statePath).toString('utf-8');
          } catch {
            throw new Error(`Run state not found: ${statePath}`);
          }
          const state = JSON.parse(content) as RunState;

          if (options.json) {
            console.log(JSON.stringify({ status: 'success', data: state }, null, 2));
          } else {
            printRunState(state, options.verbose);
          }
        } else if (options.workflowId) {
          // Status for specific workflow by ID
          const workflow = new FaberWorkflow();
          const status = workflow.status.get(options.workflowId);

          if (options.json) {
            console.log(JSON.stringify({ status: 'success', data: status }, null, 2));
          } else {
            console.log(chalk.bold(`Workflow Status: ${options.workflowId}`));
            console.log(`  Current Phase: ${status.currentPhase || 'N/A'}`);
            console.log(`  Progress: ${status.progress}%`);
          }
        } else if (options.workId) {
          // Status for work item's active workflow
          const state = stateManager.workflow.getActive(options.workId);

          if (!state) {
            // Runs started by workflow-execute or the workflow-run skill, newest first
            const runs = RunStateStore.listAll(getRunsDir(), { workId: options.workId });
            if (runs.length > 0) {
              if (options.json) {
                console.log(JSON.stringify({ status: 'success', data: runs[0] }, null, 2));
              } else {
                printRunState(runs[0], options.verbose);
                if (runs.length > 1) {
                  console.log(chalk.gray(`\n${runs.length - 1} earlier run(s) for work item #${options.workId}; list all runs with run-inspect`));
                }
              }
              return;
            }

            if (options.json) {
              console.log(JSON.stringify({
                status: 'success',
                data: { active: false, message: 'No active workflow' },
              }, null, 2));
            } else {
              console.log(chalk.yellow(`No active workflow for work item #${options.workId}`));
            }
            return;
          }

          if (options.json) {
            console.log(JSON.stringify({ status: 'success', data: state }, null, 2));
          } else {
            console.log(chalk.bold(`Workflow Status: Work Item #${options.workId}`));
            console.log(`  Workflow ID: ${state.workflow_id}`);
            console.log(`  State: ${getStateColor(state.status)(state.status)}`);
            console.log(`  Current Phase: ${state.current_phase || 'N/A'}`);
            console.log(`  Started: ${state.started_at || 'N/A'}`);

            if (options.verbose && state.phase_states) {
              console.log(chalk.yellow('\nPhase Details:'));
              Object.entries(state.phase_states).forEach(([phase, phaseState]) => {
                const ps = phaseState as { status: string };
                const icon = ps.status === 'completed' ? chalk.green('✓') :
                             ps.status === 'in_progress' ? chalk.cyan('→') :
                             ps.status === 'failed' ? chalk.red('✗') : chalk.gray('○');
                console.log(`  ${icon} ${phase}`);
              });
            }
          }
        } else {
          // List all workflows, and all runs started by workflow-execute or the workflow-run skill
          const workflows = stateManager.workflow.list();
          const runs = RunStateStore.listAll(getRunsDir());

          if (options.json) {
            console.log(JSON.stringify({ status: 'success', data: workflows, runs }, null, 2));
          } else {
            if (workflows.length === 0 && runs.length === 0) {
              console.log(chalk.yellow('No workflows found'));
            }
            if (workflows.length > 0) {
              console.log(chalk.bold('Workflows:'));
              workflows.forEach((wf: any) => {
                const stateColor = getStateColor(wf.status);
                console.log(`  ${wf.workflow_id}: work #${wf.work_id} - ${wf.current_phase || 'N/A'} [${stateColor(wf.status)}]`);
              });
            }
            if (runs.length > 0) {
              console.log(chalk.bold('Runs:'));
              runs.forEach((run) => {
                const stateColor = getStateColor(run.status);
                console.log(`  ${run.run_id}: work #${run.work_id ?? 'N/A'} - ${run.current_step_id || run.current_phase || 'N/A'} [${stateColor(run.status)}]`);
              });
            }
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-recover command
 */
export function createRecoverCommand(): Command {
  return new Command('workflow-recover')
    .description('Recover a workflow from checkpoint')
    .argument('<workflow_id>', 'Workflow ID to recover')
    .option('--checkpoint <id>', 'Specific checkpoint ID to recover from')
    .option('--phase <phase>', 'Recover to specific phase')
    .option('--json', 'Output as JSON')
    .action(async (workflowId: string, options) => {
      try {
        const stateManager = new StateManager();

        const state = stateManager.workflow.recover(workflowId, {
          checkpointId: options.checkpoint,
          fromPhase: options.phase,
        });

        if (options.json) {
          console.log(JSON.stringify({ status: 'success', data: state }, null, 2));
        } else {
          console.log(chalk.green(`✓ Recovered workflow: ${workflowId}`));
          console.log(chalk.gray(`  Current phase: ${state.current_phase}`));
          console.log(chalk.gray(`  Status: ${state.status}`));
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-cleanup command
 */
export function createCleanupCommand(): Command {
  return new Command('workflow-cleanup')
    .description('Clean up old workflow states')
    .option('--max-age <days>', 'Delete workflows older than N days', '30')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const stateManager = new StateManager();

        const result = stateManager.cleanup(parsePositiveInteger(options.maxAge, 'max age (days)'));

        if (options.json) {
          console.log(JSON.stringify({ status: 'success', data: result }, null, 2));
        } else {
          if (result.deleted === 0) {
            console.log(chalk.yellow('No workflows to clean up'));
          } else {
            console.log(chalk.green(`✓ Cleaned up ${result.deleted} workflow(s)`));
          }
          if (result.errors.length > 0) {
            console.log(chalk.yellow(`\nErrors (${result.errors.length}):`));
            result.errors.forEach((err: string) => {
              console.log(chalk.red(`  - ${err}`));
            });
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-create command
 */
export function createWorkflowCreateCommand(): Command {
  return new Command('workflow-create')
    .description('Create a new workflow definition')
    .argument('<name>', 'Workflow name (lowercase, hyphens allowed)')
    .option('--template <id>', 'Copy from existing workflow template')
    .option('--description <text>', 'Workflow description')
    .option('--json', 'Output as JSON')
    .action(async (name: string, options) => {
      try {
        const result = createWorkflow({
          name,
          template: options.template,
          description: options.description,
        });

        if (options.json) {
          console.log(JSON.stringify({
            status: 'success',
            data: {
              entry: result.entry,
              filePath: result.filePath,
              manifestPath: result.manifestPath,
            },
          }, null, 2));
        } else {
          console.log(chalk.green(`✓ Created workflow: ${name}`));
          console.log(chalk.gray(`  File: ${result.filePath}`));
          console.log(chalk.gray(`  Manifest: ${result.manifestPath}`));
          if (options.template) {
            console.log(chalk.gray(`  Template: ${options.template}`));
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-update command
 */
export function createWorkflowUpdateCommand(): Command {
  return new Command('workflow-update')
    .description('Update a workflow definition')
    .argument('<name>', 'Workflow name to update')
    .option('--description <text>', 'New description')
    .option('--json', 'Output as JSON')
    .action(async (name: string, options) => {
      try {
        const entry = updateWorkflow({
          name,
          description: options.description,
        });

        if (options.json) {
          console.log(JSON.stringify({
            status: 'success',
            data: entry,
          }, null, 2));
        } else {
          console.log(chalk.green(`✓ Updated workflow: ${name}`));
          if (options.description) {
            console.log(chalk.gray(`  Description: ${options.description}`));
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-inspect command
 */
export function createWorkflowInspectCommand(): Command {
  return new Command('workflow-inspect')
    .description('Inspect a workflow definition')
    .argument('<name>', 'Workflow name to inspect')
    .option('--json', 'Output as JSON')
    .action(async (name: string, options) => {
      try {
        const result = inspectWorkflow({ workflowId: name });

        if (options.json) {
          console.log(JSON.stringify({
            status: 'success',
            data: result,
          }, null, 2));
        } else {
          console.log(chalk.bold(`Workflow: ${result.entry.id}`));
          if (result.entry.description) {
            console.log(`  Description: ${result.entry.description}`);
          }
          console.log(`  File: ${result.filePath}`);
          console.log(`  File exists: ${result.fileExists ? chalk.green('yes') : chalk.red('no')}`);
          if (result.fileSize !== undefined) {
            console.log(`  File size: ${result.fileSize} bytes`);
          }
          if (result.lastModified) {
            console.log(`  Last modified: ${result.lastModified}`);
          }
          if (result.content) {
            const content = result.content;
            if (content['phases'] && typeof content['phases'] === 'object') {
              const phases = Object.keys(content['phases'] as Record<string, unknown>);
              console.log(`  Phases: ${phases.join(', ')}`);
            }
            if (content['extends']) {
              console.log(`  Extends: ${content['extends']}`);
            }
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-resolve command.
 *
 * Resolves a workflow with full inheritance chain merging via WorkflowResolver.
 * Unlike workflow-inspect (which only looks in project-local registry),
 * workflow-resolve also searches bundled plugin defaults — making it the
 * CLI equivalent of merge-workflows.sh and the correct tool for agents and
 * skills that need a fully-merged workflow definition.
 *
 * Works identically in Claude Code and pi installs: WorkflowResolver uses
 * __dirname to locate bundled workflows without any environment configuration.
 */
export function createWorkflowResolveCommand(): Command {
  return new Command('workflow-resolve')
    .description('Resolve a workflow with full inheritance chain merging (includes bundled plugin defaults)')
    .argument('<id>', 'Workflow ID to resolve (e.g. "core", "default", "project:my-workflow")')
    .option('--project-root <path>', 'Project root directory (default: cwd)')
    .option('--json', 'Output as JSON')
    .action(async (id: string, options) => {
      try {
        const resolver = new WorkflowResolver({
          projectRoot: options.projectRoot,
        });
        const workflow = await resolver.resolveWorkflow(id);

        if (options.json) {
          console.log(JSON.stringify({ status: 'success', workflow }, null, 2));
        } else {
          console.log(chalk.bold(`Workflow: ${workflow.id}`));
          if (workflow.description) {
            console.log(`  Description: ${workflow.description}`);
          }
          console.log(`  Inheritance chain: ${workflow.inheritance_chain.join(' → ')}`);
          if (workflow.skipped_steps?.length) {
            console.log(`  Skipped steps: ${workflow.skipped_steps.join(', ')}`);
          }
          console.log();
          for (const [phase, def] of Object.entries(workflow.phases)) {
            const steps = def.steps ?? [];
            const enabled = def.enabled !== false;
            console.log(
              chalk.cyan(`  ${phase}`),
              enabled ? '' : chalk.gray('(disabled)'),
              chalk.gray(`${steps.length} steps`)
            );
          }
        }
      } catch (error) {
        if (options.json) {
          const msg = error instanceof Error ? error.message : String(error);
          const paths = (error as { searchedPaths?: string[] }).searchedPaths;
          console.error(JSON.stringify({
            status: 'failure',
            message: msg,
            errors: paths ? [`Searched: ${paths.join(', ')}`] : [msg],
          }));
        } else {
          console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
        }
        process.exit(1);
      }
    });
}

/**
 * Create the workflow-debug command
 */
export function createWorkflowDebugCommand(): Command {
  return new Command('workflow-debug')
    .description('Debug a workflow run')
    .option('--run-id <id>', 'Run ID to debug')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        if (!options.runId) {
          throw new Error('--run-id is required');
        }

        const report = debugWorkflow(options.runId);

        if (options.json) {
          console.log(JSON.stringify({
            status: 'success',
            data: report,
          }, null, 2));
        } else {
          console.log(chalk.bold(`Debug Report: ${report.runId}`));
          console.log(`  Found: ${report.found ? chalk.green('yes') : chalk.red('no')}`);

          if (report.state) {
            const state = report.state as Record<string, unknown>;
            console.log(chalk.cyan('\nState:'));
            console.log(`  Status: ${state['status']}`);
            console.log(`  Phase: ${state['current_phase']}`);
            console.log(`  Updated: ${state['updated_at']}`);
          }

          if (report.events && report.events.length > 0) {
            console.log(chalk.cyan(`\nEvents: ${report.events.length}`));
            const lastEvents = report.events.slice(-5);
            lastEvents.forEach((e: string) => console.log(chalk.gray(`  ${e}`)));
            if (report.events.length > 5) {
              console.log(chalk.gray(`  ... and ${report.events.length - 5} more`));
            }
          }

          if (report.issues.length > 0) {
            console.log(chalk.yellow('\nIssues:'));
            report.issues.forEach((i: string) => console.log(chalk.yellow(`  - ${i}`)));
          } else {
            console.log(chalk.green('\nNo issues detected'));
          }
        }
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

/**
 * Create the workflow-batch-plan command
 */
export function createBatchPlanCommand(): Command {
  return new Command('workflow-batch-plan')
    .description('Initialize a batch of workflows for sequential planning and unattended execution')
    .requiredOption('--work-id <ids>', 'Comma-separated work item IDs (e.g., "258,259,260")')
    .option('--name <batch-id>', 'Custom batch name/ID (default: auto-generated timestamp)')
    .option('--autonomous', 'Continue on plan failures without prompting')
    .option('--force-new', 'Force new plan generation even if plans already exist')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        await executeBatchPlanCommand(options);
      } catch (error) {
        handleWorkflowError(error, options);
      }
    });
}

// ─── Batch Implementation ───────────────────────────────────────────────────

import fs from 'fs/promises';
import path from 'path';
import { spawnSync } from 'child_process';

interface BatchItem {
  work_id: string;
  status: 'pending' | 'planned' | 'plan_failed' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  plan_id: string | null;
  run_id: string | null;
  started_at: string | null;
  completed_at: string | null;
  skipped: boolean;
  error: string | null;
}

interface BatchState {
  batch_id: string;
  status: 'planning' | 'planned' | 'planning_partial' | 'in_progress' | 'completed' | 'completed_with_failures' | 'paused';
  autonomous: boolean;
  force_new: boolean;
  created_at: string;
  updated_at: string;
  items: BatchItem[];
}

function getBatchDir(batchId: string): string {
  return path.join(process.cwd(), '.fractary', 'faber', 'batches', batchId);
}

function generateBatchId(): string {
  const now = new Date();
  const ts = now.toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z');
  return `batch-${ts}`;
}

async function writeBatchState(batchId: string, state: BatchState): Promise<void> {
  state.updated_at = new Date().toISOString();
  const statePath = path.join(getBatchDir(batchId), 'state.json');
  await fs.writeFile(statePath, JSON.stringify(state, null, 2));
}

async function executeBatchPlanCommand(options: {
  workId: string;
  name?: string;
  autonomous?: boolean;
  forceNew?: boolean;
  json?: boolean;
}): Promise<void> {
  const workIds = options.workId.split(',').map((id: string) => id.trim()).filter(Boolean);

  if (workIds.length === 0) {
    throw new Error('--work-id must contain at least one work item ID');
  }

  const batchId = options.name || generateBatchId();
  const batchDir = getBatchDir(batchId);
  const now = new Date().toISOString();

  if (!options.json) {
    console.log(chalk.blue.bold('═══════════════════════════════════════════════'));
    console.log(chalk.blue.bold('  FABER BATCH PLAN'));
    console.log(chalk.blue.bold('═══════════════════════════════════════════════'));
    console.log(chalk.gray(`Batch ID: ${batchId}`));
    console.log(chalk.gray(`Work IDs: ${workIds.join(', ')}`));
    console.log(chalk.gray(`Items: ${workIds.length}`));
    console.log('');
  }

  // Create batch directory
  await fs.mkdir(batchDir, { recursive: true });

  // Write queue.txt
  const queueLines = [
    '# FABER Batch Queue',
    `# Batch ID: ${batchId}`,
    `# Created: ${now}`,
    '# Format: <work-id> [--workflow custom-workflow] [--phase build,evaluate]',
    '',
    ...workIds,
  ];
  await fs.writeFile(path.join(batchDir, 'queue.txt'), queueLines.join('\n'));

  // Initialize state.json
  const state: BatchState = {
    batch_id: batchId,
    status: 'planning',
    autonomous: options.autonomous ?? false,
    force_new: options.forceNew ?? false,
    created_at: now,
    updated_at: now,
    items: workIds.map((id) => ({
      work_id: id,
      status: 'pending',
      plan_id: null,
      run_id: null,
      started_at: null,
      completed_at: null,
      skipped: false,
      error: null,
    })),
  };
  await writeBatchState(batchId, state);

  if (!options.json) {
    console.log(chalk.green(`✓ Batch created: ${batchId}`));
    console.log(chalk.gray(`  Directory: ${batchDir}`));
    console.log('');
    console.log(chalk.cyan(`→ Planning ${workIds.length} item(s)...`));
    console.log('');
  }

  // Plan each item
  let planned = 0;
  let failed = 0;

  for (let i = 0; i < workIds.length; i++) {
    const workId = workIds[i];

    if (!options.json) {
      console.log(chalk.blue(`[${i + 1}/${workIds.length}] Planning #${workId}...`));
    }

    try {
      // Invoke the existing workflow-plan CLI command as a subprocess
      const faberBin = process.argv[1];
      const planArgs = [faberBin, 'workflow-plan', '--work-id', workId, '--skip-confirm'];
      if (options.autonomous) {
        planArgs.push('--autonomy', 'autonomous');
      }
      const result = spawnSync(
        process.execPath,
        planArgs,
        { stdio: options.json ? 'pipe' : 'inherit', encoding: 'utf-8' }
      );

      if (result.status !== 0) {
        throw new Error(result.stderr || `workflow-plan exited with code ${result.status}`);
      }

      // Mark as planned
      state.items[i].status = 'planned';
      state.items[i].completed_at = new Date().toISOString();
      await writeBatchState(batchId, state);
      planned++;

      if (!options.json) {
        console.log(chalk.green(`  ✓ Planned: #${workId}`));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      state.items[i].status = 'plan_failed';
      state.items[i].error = message;
      state.items[i].completed_at = new Date().toISOString();
      await writeBatchState(batchId, state);
      failed++;

      if (!options.json) {
        console.error(chalk.red(`  ✗ Plan failed for #${workId}: ${message}`));
      }
    }
  }

  // Final state
  state.status = failed === 0 ? 'planned' : 'planning_partial';
  await writeBatchState(batchId, state);

  if (options.json) {
    console.log(JSON.stringify({
      status: 'success',
      data: { batch_id: batchId, total: workIds.length, planned, failed },
    }, null, 2));
  } else {
    console.log('');
    console.log(chalk.blue.bold('═══════════════════════════════════════════════'));
    console.log(chalk.blue.bold('  BATCH PLANNING COMPLETE'));
    console.log(chalk.blue.bold('═══════════════════════════════════════════════'));
    console.log(`Total: ${workIds.length} | Planned: ${planned} | Failed: ${failed}`);
    console.log('');
    console.log(chalk.cyan('To run this batch, use the workflow-batch-run skill:'));
    console.log(chalk.white(`  /fractary-faber-workflow-batch-run --batch ${batchId} --autonomous`));
  }
}

/**
 * Create the workflow-execute command (multi-model CLI-native execution)
 */
/**
 * Create the workflow-execute command (multi-model CLI-native execution)
 *
 * Deterministic workflow execution: code controls the step iteration loop,
 * each step is an isolated invocation with fresh context.
 *
 * Routing: `!` prefix → shell command | harness → Agent SDK/API | legacy executor
 */
/** workflow-execute exit code when the run stopped before a step that needs approval */
export const EXIT_AWAITING_APPROVAL = 3;

export function createWorkflowExecuteCommand(): Command {
  return new Command('workflow-execute')
    .description('Execute a workflow using the multi-model executor framework (CLI-native, no Claude Code required)')
    .argument('[plan-path]', 'Path to plan.json file. With --resume, it is found from the run ID when it is left out')
    .option('--model <model>', 'Default model override for all steps')
    .option('--harness <harness>', 'Default harness override: claude-code, opencode, codex, api')
    .option('--phase <phases>', 'Execute only specified phase(s) — comma-separated')
    .option('--step <step-id>', 'Execute only a specific step')
    .option('--resume <run-id>', 'Resume an earlier run, skipping the steps it completed. A record that is not here is restored from the run\'s last save')
    .option('--restore', 'Replace the run\'s record here with its last save, also when they differ (with --resume)')
    .option('--approve <step-id>', 'Approve the step a resumed run is waiting on (with --resume)')
    .option('--dry-run', 'Show what would execute without running')
    .option('--json', 'Output as JSON')
    .action(async (planPath: string | undefined, options: {
      model?: string;
      harness?: string;
      phase?: string;
      step?: string;
      resume?: string;
      restore?: boolean;
      approve?: string;
      dryRun?: boolean;
      json?: boolean;
    }) => {
      let runState: RunStateStore | undefined;
      /** The plan's path as a hint has it: as it was typed, when the plan is there */
      let planForHint = planPath ?? '';
      try {
        if (options.restore && !options.resume) {
          throw new Error('--restore needs --resume <run-id>: the run whose record here is replaced with its last save');
        }
        // An approval is given for the step a run stopped before, after the
        // person has seen where the run is: it needs --resume of that run
        if (options.approve && !options.resume) {
          throw new Error('--approve needs --resume <run-id>: approve the step a run is waiting on');
        }
        // What is wrong with the arguments is said before a record is written, or a run has one
        const phasesToRun = options.phase?.split(',').map((p: string) => p.trim()) ?? null;
        // Its case and the spaces around it never counted, nor one that is empty
        options.harness = options.harness?.trim().toLowerCase() || undefined;
        assertArguments(options.harness, phasesToRun);
        const resolvedPath = await findPlanPath(planPath, options.resume);
        if (planPath === undefined || path.resolve(planPath) !== resolvedPath) planForHint = resolvedPath;
        // Runs are stored next to the plan: .fractary/faber/runs/{plan_id}/
        const planDir = path.dirname(resolvedPath);
        // Steps run in the root the plan belongs to: the worktree, or the project
        // when no worktree was created
        const workingDirectory = getPlanRoot(resolvedPath) ?? findProjectRoot();

        // Load plan. That of a run from another machine comes with the run's record
        const readPlan = () => JSON.parse(readPlainFile(resolvedPath).toString('utf-8'));
        let plan = options.resume && !existsSync(resolvedPath) ? undefined : readPlan();
        if (options.resume) {
          // Before anything is written into the folder of this plan
          if (plan) assertRunOfPlan(options.resume, plan.id || path.basename(planDir));
          assertStepOfPlan(options.step, plan);
          if (!plan || !options.dryRun || options.restore) {
            const restored = await restoreRun({
              runId: options.resume,
              planDir,
              planPath: resolvedPath,
              // When no place was named, a record in another worktree can be the one that is meant
              checkWorktrees: planPath === undefined,
              workingDirectory,
              mode: options.dryRun ? 'local' : readRunSave(workingDirectory).mode,
              replace: options.restore,
              dryRun: options.dryRun,
              check: (state: RunState, savedPlan: SavedPlan | undefined) => {
                assertStepOfPlan(options.step, savedPlan);
                if (!options.dryRun) assertResumable(state, options.approve, { mayBeComplete: options.restore, isSaved: true });
              },
            });
            for (const line of restoreText(restored, planDir, options.dryRun)) {
              // With --json, stdout holds the result only
              (options.json ? console.error : console.log)(chalk.yellow(line));
            }
            plan ??= restored.plan === undefined ? readPlan() : JSON.parse(restored.plan);
            if (options.restore && !restored.restored) {
              const { state, statePath } = RunStateStore.load(planDir, options.resume);
              assertResumable(state, options.approve, { mayBeComplete: true });
              if (state.status === 'completed') {
                reportComplete(state, statePath, options.json, false);
                return;
              }
              throw new Error(`Run ${options.resume} was not started: its record here goes on from its last save, so nothing is to restore, and nothing was replaced. `
                + `Resume it without --restore: ${resumeCommand(options.resume, resolvedPath)}`);
            }
          }
          if (options.restore && !options.dryRun) {
            const { state, statePath } = RunStateStore.load(planDir, options.resume);
            assertResumable(state, options.approve, { mayBeComplete: true });
            if (state.status === 'completed') {
              reportComplete(state, statePath, options.json, true);
              return;
            }
          }
        } else {
          assertStepOfPlan(options.step, plan);
        }

        if (!plan.workflow?.phases) {
          throw new Error('Invalid plan: missing workflow.phases');
        }

        // Create executor registry with defaults
        const registry = ExecutorRegistry.createDefault();

        // Legacy executor support (for backward compatibility)
        const workflowExecutor = plan.workflow.executor || (options.model && !options.harness ? {
          provider: 'claude',
          model: options.model,
        } : undefined);

        // Create workflow executor
        const executor = new WorkflowExecutor(registry);

        // Extract metadata from plan
        const planWorkId: string | undefined = plan.source?.work_id || plan.items?.[0]?.work_id;
        const workId = planWorkId || 'unknown';
        const issue = plan.items?.[0]?.issue;
        const planId: string = plan.id || path.basename(planDir);
        // A new run's record needs an ID in FABER's form. An earlier run is resumed under the ID it has
        if (!options.resume && !(typeof planId === 'string' && PLAN_ID_PATTERN.test(planId))) {
          throw new Error(
            `Plan ID "${planId}" cannot name a run: it may hold only lower-case letters and digits, in parts joined by single hyphens, such as acme-widgets-7. ` +
            `Set "id" in ${resolvedPath} to an ID of that form, or make the plan again with workflow-plan`
          );
        }
        // Nor may free text get into the record through a step's or the workflow's ID, and a step
        // that cannot run is said before the run has a record. A plan from a save is asked the same
        const fault = options.resume ? undefined : findPlanFault(plan.workflow);
        if (fault) throw new Error(`${fault} in its workflow file, and make the plan again with workflow-plan --force-new`);
        const branch = plan.items?.[0]?.branch?.name;

        // Determine harness display
        // The executor's order: the workflow's defaults come before --harness and --model
        const defaultHarness = plan.workflow.defaults?.harness || options.harness || 'claude-code';
        const defaultModel = plan.workflow.defaults?.model || options.model;

        if (!options.json) {
          console.log(chalk.blue.bold('FABER CLI-Native Workflow Execution'));
          console.log(chalk.gray('═'.repeat(50)));
          console.log(chalk.gray(`Plan: ${resolvedPath}`));
          console.log(chalk.gray(`Work ID: ${workId}`));
          console.log(chalk.gray(`Workflow: ${plan.workflow.id}`));
          console.log(chalk.gray(`Directory: ${workingDirectory}`));
          console.log(chalk.gray(`Harness: ${defaultHarness}`));
          if (defaultModel) {
            console.log(chalk.gray(`Model: ${defaultModel}`));
          }
          if (options.dryRun) {
            console.log(chalk.yellow.bold('\n⚡ DRY RUN — no steps will be executed'));
          }
          console.log('');
        }

        // Dry run: show step routing and exit
        if (options.dryRun) {
          const phaseNames = ['frame', 'architect', 'build', 'evaluate', 'release'] as const;
          for (const phaseName of phaseNames) {
            const phase = plan.workflow.phases[phaseName];
            if (!phase?.enabled && phase?.enabled !== undefined) continue;
            if (!phase?.steps?.length) continue;
            console.log(chalk.cyan(`\n${phaseName.toUpperCase()}`));
            for (const step of phase.steps) {
              const isCmd = step.prompt?.trim().startsWith('!');
              const harness = step.harness || plan.workflow.phase_defaults?.[phaseName]?.harness || defaultHarness;
              const model = step.model || plan.workflow.phase_defaults?.[phaseName]?.model || defaultModel || '';
              const tag = isCmd
                ? chalk.green('[command]')
                : chalk.magenta(`[${harness}${model ? `:${model}` : ''}]`);
              console.log(chalk.gray(`  ${step.id} ${tag}`));
              if (isCmd) {
                console.log(chalk.gray(`    → ${step.prompt.trim().slice(1)}`));
              }
            }
          }
          return;
        }

        // A value that is not known refuses the run here, before it has a record
        const save = readRunSave(workingDirectory);

        // Run state: resume an earlier run of this plan, or start a new one
        if (options.resume) {
          const earlierRun = RunStateStore.load(planDir, options.resume);
          assertResumable(earlierRun.state, options.approve);
          runState = earlierRun;
        } else {
          const unfinished = RunStateStore.listForPlan(planDir).find((s) => s.status !== 'completed');
          runState = RunStateStore.create(planDir, {
            planId,
            workId: planWorkId ?? null,
            workflowId: plan.workflow.id ?? null,
            phases: plan.workflow.phases,
          });
          if (unfinished && !options.json) {
            console.log(chalk.yellow(`Note: run ${unfinished.run_id} of this plan is ${unfinished.status}. To continue it instead, use --resume ${unfinished.run_id}`));
          }
        }

        if (!options.json) {
          console.log(chalk.gray(`Run: ${runState.runId}${options.resume ? ' (resumed)' : ''}`));
          console.log(chalk.gray(`State: ${path.relative(process.cwd(), runState.statePath)}`));
        }
        if (save.from === 'default') {
          // With --json, stdout holds the result only
          (options.json ? console.error : console.log)(chalk.gray(
            'Saves: the record of this run stays on this machine. To push it to the code host, set faber.runs.save or FABER_RUNS_SAVE to push or required'
          ));
        } else if (save.from === 'unreadable' && options.json) {
          // Without --json, the run's own warning is printed
          console.error(chalk.yellow('Saves: faber.runs.save could not be read from .fractary/config.yaml, so the record of this run stays on this machine'));
        }

        // Execute
        let archiveTimedOut = false;
        const result = await executor.execute(
          { ...toExecutorWorkflow(plan.workflow), executor: workflowExecutor, inheritance_chain: plan.workflow.inheritance_chain },
          {
            workId,
            issue: issue ? { number: issue.number, title: issue.title, body: '' } : undefined,
            workingDirectory,
            phasesToRun: phasesToRun || undefined,
            stepToRun: options.step || null,
            planId,
            planPath: resolvedPath,
            branch,
            cliVersion: getCliVersion(),
            plannedWorkflow: toExecutorWorkflow(plan.workflow),
            cliHarness: options.harness as any,
            cliModel: options.model,
            runState,
            save: save.mode,
            // The run warns about it
            saveSettingNotRead: save.from === 'unreadable',
            detailArchive: readDetailArchive(workingDirectory),
            onDetailArchive: (outcome: RunDetailArchiveOutcome) => {
              archiveTimedOut = outcome.reason === 'timeout';
              if (!options.json) {
                console.log((outcome.reason ? chalk.yellow : chalk.gray)(`  Detail: ${archiveText(outcome)}`));
              }
            },
            approvedSteps: options.approve ? [options.approve] : undefined,
            approvedBy: options.approve ? approverName(workingDirectory) : undefined,
            onApprovalRequired: (phase: string, step: { id: string }, reason: string) => {
              if (!options.json) {
                console.log(chalk.yellow(`  ⏸ ${phase}:${step.id} needs approval: ${reason}`));
              }
            },
            onStepSkipped: (_phase: string, step: { id: string }, reason: string) => {
              if (!options.json) {
                console.log(chalk.gray(`  ⏭ ${step.id} (${reason})`));
              }
            },
            onFailureHandler: (_phase: string, step: { id: string }, handler: string, handlerResult: FailureText & { status: string }) => {
              if (!options.json) {
                const command = handler.trim().split(/\s+/)[0];
                const error = handlerResult.error ? `: ${failureText(handlerResult)}` : '';
                console.log(chalk.gray(`    on_failure ${command} for ${step.id}: ${handlerResult.status}${error}`));
              }
            },
            onStepRetry: (_phase: string, step: { id: string }, attempt: number, reason: string) => {
              if (!options.json) {
                console.log(chalk.yellow(`  ↻ ${step.id}: attempt ${attempt} (${reason})`));
              }
            },
            onWarning: (message: string) => {
              if (!options.json) {
                console.log(chalk.yellow(`⚠ ${message}`));
              }
            },
            onPhaseStart: (phase: string) => {
              if (!options.json) {
                console.log(chalk.cyan(`\n→ Phase: ${phase.toUpperCase()}`));
              }
            },
            onStepStart: (_phase: string, step: any, index: number, total: number) => {
              if (!options.json) {
                const isCmd = step.prompt?.trim().startsWith('!');
                const stepHarness = step.harness || step.executor?.provider;
                const tag = isCmd
                  ? chalk.green('[command]')
                  : stepHarness
                    ? chalk.magenta(`[${stepHarness}${step.model ? `:${step.model}` : ''}]`)
                    : chalk.gray(`[${defaultHarness}]`);
                console.log(chalk.gray(`  [${index + 1}/${total}] ${step.name} ${tag}`));
              }
            },
            onStepComplete: (_phase: string, step: any, stepResult: any) => {
              if (!options.json) {
                const icon = stepResult.status === 'success' ? chalk.green('✓') :
                             stepResult.status === 'warning' ? chalk.yellow('⚠') :
                             chalk.red('✗');
                const providerInfo = stepResult.metadata.provider === 'command'
                  ? chalk.green('cmd')
                  : `${stepResult.metadata.provider}`;
                console.log(`  ${icon} ${step.id} [${providerInfo}] (${stepResult.metadata.duration_ms}ms)`);
                if (stepResult.metadata.tokens_used) {
                  console.log(chalk.gray(`    tokens: ${stepResult.metadata.tokens_used.input}→${stepResult.metadata.tokens_used.output}`));
                }
                if (stepResult.metadata.cost_usd !== undefined) {
                  console.log(chalk.gray(`    cost: $${stepResult.metadata.cost_usd.toFixed(4)}`));
                }
                if (stepResult.error) {
                  console.log(chalk.red(`    error: ${failureText(stepResult)}`));
                }
                if (stepResult.reason) {
                  console.log(chalk.gray(`    reason: ${stepResult.reason}`));
                }
                if (stepResult.response_issues?.length) {
                  console.log(chalk.gray(`    response issues: ${stepResult.response_issues.join('; ')}`));
                }
              }
            },
            onPhaseComplete: (phase: string, status: string) => {
              if (!options.json) {
                const icon = status === 'completed' ? chalk.green('✓') :
                             status === 'skipped' ? chalk.gray('⏭') :
                             chalk.red('✗');
                console.log(`  ${icon} Phase ${phase} ${status}`);
              }
            },
          },
        );

        const waiting = result.awaiting_approval;
        if (options.json) {
          console.log(JSON.stringify({ status: 'success', data: result }, null, 2));
        } else {
          console.log(chalk.gray('\n' + '═'.repeat(50)));
          const statusIcon = result.status === 'completed' ? chalk.green('✓')
            : waiting ? chalk.yellow('⏸')
            : chalk.red('✗');
          console.log(`${statusIcon} Workflow ${result.status} (${result.duration_ms}ms)`);
          console.log(chalk.gray(`  Steps: ${result.steps_completed}/${result.steps_total}`));
          if (result.steps_already_completed) {
            console.log(chalk.gray(`  Skipped (completed earlier in this run): ${result.steps_already_completed}`));
          }
          console.log(chalk.gray(`  Run: ${result.run_id} [${result.run_status}]`));
          if (result.cost_usd !== undefined) {
            console.log(chalk.gray(`  Cost: $${result.cost_usd.toFixed(2)} (the run so far, across resumes)`));
          }
          if (result.error_code) {
            console.log(chalk.red(`  ${SAVE_STOPS[result.error_code]}`));
          }
          if (waiting) {
            console.log(chalk.yellow(`\nWaiting for approval of ${waiting.phase}:${waiting.step_id}: ${waiting.reason}`));
            console.log(chalk.cyan(`To approve and continue: ${resumeCommand(result.run_id ?? '', planForHint)} --approve ${waiting.step_id}`));
          } else if (result.run_status !== 'completed' && result.error_code !== 'other_runner') {
            console.log(chalk.cyan(`\nTo resume: ${resumeCommand(result.run_id ?? '', planForHint)}`));
          }
        }

        if (result.status === 'failed') {
          process.exit(1);
        }
        if (waiting) {
          // Distinct exit code: stopped before a step until a person approves it
          process.exit(EXIT_AWAITING_APPROVAL);
        }
        if (archiveTimedOut) {
          // A request that storage never answered would keep this process running
          process.exit(0);
        }
      } catch (error) {
        if (runState && !options.json && !(error instanceof RunNotStartedError)) {
          console.error(chalk.cyan(`To resume: ${resumeCommand(runState.runId, planForHint)}`));
        }
        handleWorkflowError(error, options);
      }
    });
}

// Helper functions

/**
 * Where the plan of a run is: at the path that was given, or, for a run that is resumed
 * without one, in the plan's folder under the project's runs folder. A path that was given
 * is where the person wants the run, so no other one takes its place. Nothing need be there
 * when it is the place for the run in a project's runs folder, inside a work tree of this repository.
 * @throws Error when it is a folder, and when a run is resumed with any other path where
 *   neither a plan nor its record is
 */
async function findPlanPath(given: string | undefined, runId: string | undefined): Promise<string> {
  const givenPath = given === undefined ? undefined : path.resolve(given);
  if (givenPath !== undefined && statSync(givenPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${givenPath} is a folder. Give the path of the plan in it, such as ${path.join(givenPath, 'plan.json')}`);
  }
  if (!runId) {
    if (givenPath === undefined) {
      throw new Error('A plan path is needed: fractary-faber workflow-execute <plan-path>. Only --resume <run-id> finds the plan by itself');
    }
    return givenPath;
  }
  const run = parseRunId(runId);
  if (givenPath !== undefined) {
    const planPath = givenPath;
    if (existsSync(planPath)) return planPath;
    const planDir = path.dirname(planPath);
    const isHere = run && [RunStateStore.statePathFor(planDir, runId), path.join(planDir, run.suffix, 'events.jsonl')].some(existsSync);
    if (isHere) return path.join(planDir, 'plan.json');
    if (await isRunPlace(planPath, runId, process.cwd())) return planPath;
    const place = run ? `, which is {checkout}/${path.relative('/', getPlanPath(runId, '/'))}` : '';
    throw new Error(`No plan is at ${planPath}, nor a record of run ${runId} beside it. To have the record restored from the run's last save, `
      + `run this command without a path in the checkout where the run is to live, or give the run's path in that checkout${place}`);
  }
  const planId = run?.planId;
  // An older run can have an ID that is not in FABER's form, but none names another folder
  if (!planId || planId === '.' || planId === '..' || /[/\\]/.test(planId)) {
    throw new Error(`Invalid run ID: ${runId} (expected {plan_id}-run-{timestamp})`);
  }
  return getPlanPath(runId);
}

const HARNESSES: readonly string[] = ['claude-code', 'opencode', 'codex', 'api'];

/** An empty entry of --phase names nothing, and is no error. @throws Error when --harness or --phase names what there is not */
function assertArguments(harness: string | undefined, phases: string[] | null): void {
  if (harness !== undefined && !HARNESSES.includes(harness)) {
    throw new Error(`Unknown harness: ${harness} (expected ${HARNESSES.join(', ')})`);
  }
  const unknown = phases?.find((phase) => phase !== '' && !RUN_PHASES.includes(phase));
  if (unknown !== undefined) {
    throw new Error(`Unknown phase: "${unknown}" (expected one or more of ${RUN_PHASES.join(', ')})`);
  }
}

/** @throws Error when --step names no step of the plan. A plan that is not known, or cannot be run, is for others to refuse */
function assertStepOfPlan(step: string | undefined, plan: SavedPlan | undefined): void {
  if (!step || !plan?.workflow?.phases) return;
  const steps = Object.values(plan.workflow.phases).flatMap((phase) => phase?.steps ?? []);
  if (!steps.some(({ id }) => id === step)) throw new Error(`The plan has no step ${step}`);
}

/** @throws Error when a run is not one of the plan */
function assertRunOfPlan(runId: string, planId: string): void {
  const parsed = parseRunId(runId);
  if (!parsed) {
    throw new Error(`Invalid run ID: ${runId} (expected ${planId}-run-{timestamp})`);
  }
  if (parsed.planId !== planId) {
    throw new Error(`Run ${runId} belongs to plan ${parsed.planId}, not ${planId}`);
  }
}

/**
 * @param mayBeComplete - Whether only its record is asked for, so that a complete run is no error
 * @param isSaved - Whether the state is the one in the run's last save, and the record here is another one or none
 * @throws Error when a run cannot go on from this state, or not with this approval
 */
function assertResumable(state: RunState, approve: string | undefined, { mayBeComplete = false, isSaved = false } = {}): void {
  if (state.status === 'completed' && !mayBeComplete) {
    throw new Error(`Run ${state.run_id} already completed: the run is complete, and no step is left. To run the plan again, omit --resume.`
      + (isSaved ? ' To have the record of its last save here, add --restore' : ''));
  }
  if (!approve) return;
  const waiting = state.awaiting_approval;
  if (state.status !== 'awaiting_approval' || !waiting) {
    throw new Error(`Run ${state.run_id} is not waiting for an approval`);
  }
  if (waiting.step_id !== approve) {
    throw new Error(`Run ${state.run_id} is waiting for approval of ${waiting.step_id}, not ${approve}`);
  }
}

/** What a restore did, for a person to read */
function restoreText({ restored, unsaved, kept, again }: RunRestoreOutcome, planDir: string, dryRun = false): string[] {
  if (!restored) return [];
  // It names the folder, so that a person sees where the run is now
  const lines = dryRun
    ? [{
      missing: `Record: not here. It would be restored from its last save into ${planDir}`,
      behind: `Record: older than its last save. It would be restored from there into ${planDir}`,
      state: `Record: its state is older than its last save. It would be restored from there into ${planDir}, and its event log would stay`,
      replaced: `Record: the one in ${planDir} would be replaced with its last save, and kept in the run's detail folder`,
      plan: `Record: its plan is not here. It would be restored from its last save into ${planDir}`,
    }[restored]]
    : [{
      missing: `Record: restored from its last save into ${planDir}. It was not here`,
      behind: `Record: restored from its last save into ${planDir}. The one here was older`,
      state: `Record: its state is restored from its last save into ${planDir}. The one here was older. Its event log is as it was`,
      replaced: `Record: restored from its last save into ${planDir}. The one here is kept in ${path.relative(process.cwd(), kept ?? '')}`,
      plan: `Record: its plan was not here, and is restored from its last save into ${planDir}`,
    }[restored]];
  if (again) {
    const isOne = again.length === 1;
    lines.push(`Steps: ${again.join(', ')} ${isOne ? 'is' : 'are'} completed in the record ${dryRun ? 'here' : 'that was here'} and not in that save, so ${isOne ? 'it' : 'they'} ${dryRun ? 'would run again' : `${isOne ? 'runs' : 'run'} again`} when the run gets to ${isOne ? 'it' : 'them'}`);
  }
  if (unsaved > 0) {
    const [paths, were, are] = unsaved === 1 ? ['path', 'was', 'is'] : ['paths', 'were', 'are'];
    lines.push(`Work: ${unsaved} changed ${paths} of the working tree it ran in ${were} in no commit at that save, and ${are} ${restored === 'missing' ? 'not here' : 'not in it'}`);
  }
  return lines;
}

/** What `--restore` of a complete run ends with: no step is left, and its record is the last save's, or goes on from that */
function reportComplete(state: RunState, statePath: string, json: boolean | undefined, isRestored: boolean): void {
  if (!json) {
    const what = isRestored ? 'its record here is the one of its last save' : 'its record here goes on from its last save, so nothing is to restore';
    console.log(chalk.green(`✓ Run ${state.run_id} is complete, and ${what}. No step ran`));
    return;
  }
  const steps = Object.values(state.phases).filter((phase) => phase.enabled !== false).flatMap((phase) => Object.values(phase.steps));
  const done = steps.filter(({ status }) => status === 'completed' || status === 'skipped').length;
  const data = {
    status: 'completed', phases: [], duration_ms: 0, steps_completed: done, steps_total: steps.length, steps_already_completed: done,
    run_id: state.run_id, state_path: statePath, run_status: state.status, cost_usd: state.cost_usd,
  };
  console.log(JSON.stringify({ status: 'success', data }, null, 2));
}

/** Why a run stopped over its saves, for a person to read */
const SAVE_STOPS: Record<RunSaveErrorCode, string> = {
  other_runner: 'Another runner continued this run, so this one stopped and left the other\'s saves as they are',
  save_required: 'The last save is not on the code host. faber.runs.save is required, so no step starts without it',
};

/**
 * The operating-system user who runs this command, for the run's committed record.
 * Undefined when the project's `faber.runs.approver_name` is false, when its config
 * cannot be read, so that it may say so, and when the system has no name for the user.
 */
function approverName(planRoot: string): string | undefined {
  try {
    return mayNameApprover(planRoot, process.cwd()) ? os.userInfo().username : undefined;
  } catch {
    return undefined;
  }
}

/** What a stop archived, for a person to read. Only here does it have the text of an error, which can name a folder */
function archiveText({ storage, archived, files, reason, error }: RunDetailArchiveOutcome): string {
  const sent = `${files} ${files === 1 ? 'file' : 'files'} sent`;
  if (archived) return `archived to ${storage} (${sent})`;
  if (reason) return `not archived${storage ? ` to ${storage}` : ''}: ${reason} (${sent})${error ? `: ${error}` : ''}`;
  // Some or all of it was never written, or is gone
  return storage ? `not all archived to ${storage}: none or not all of it is on this machine (${sent})` : 'not archived, only on this machine (faber.runs.detail_archive is not set)';
}

/** What a step or handler result says about its failure */
interface FailureText {
  error?: string;
  error_detail?: string;
  errors?: string[];
}

/** The whole failure text, for a person to read. The run's state file keeps only `error`. */
function failureText(result: FailureText): string {
  return [result.error, result.error_detail, result.errors?.join('; ')].filter(Boolean).join(': ');
}

function printRunState(state: RunState, verbose?: boolean): void {
  console.log(chalk.bold(`Run: ${state.run_id}`));
  console.log(`  Plan: ${state.plan_id || 'N/A'}`);
  console.log(`  Work ID: ${state.work_id ?? 'N/A'}`);
  console.log(`  Workflow: ${state.workflow_id ?? 'N/A'}`);
  console.log(`  State: ${getStateColor(state.status)(state.status)}`);
  console.log(`  Current Step: ${state.current_step_id || state.current_phase || 'N/A'}`);
  console.log(`  Started: ${state.started_at || 'N/A'}`);
  console.log(`  Updated: ${state.updated_at || 'N/A'}`);
  if (state.cost_usd !== undefined) {
    console.log(`  Cost: $${state.cost_usd.toFixed(2)}`);
  }
  if (state.error) {
    console.log(chalk.red(`  Error: ${state.error}`));
  }
  if (state.pause_reason) {
    console.log(chalk.yellow(`  Paused: ${state.pause_reason}`));
  }
  if (state.awaiting_approval) {
    const waiting = state.awaiting_approval;
    console.log(chalk.yellow(`  Awaiting approval: ${waiting.phase}:${waiting.step_id} (${waiting.reason})`));
  }

  console.log(chalk.yellow('\nPhases:'));
  for (const [phase, phaseState] of Object.entries(state.phases ?? {})) {
    const steps = Object.entries(phaseState.steps ?? {});
    const done = steps.filter(([, s]) => s.status === 'completed' || s.status === 'skipped').length;
    const retries = phaseState.retry_count ? `, ${phaseState.retry_count} ${phaseState.retry_count === 1 ? 'retry' : 'retries'}` : '';
    const label = phaseState.enabled === false ? ' (disabled)' : ` (${done}/${steps.length} steps${retries})`;
    console.log(`  ${getStatusIcon(phaseState.status)} ${phase}${label}`);
    if (verbose && phaseState.enabled !== false) {
      for (const [stepId, step] of steps) {
        const attempts = step.attempts && step.attempts > 1 ? chalk.gray(` [${step.attempts} attempts]`) : '';
        const icon = step.status === 'completed' && step.result === 'warning' ? chalk.yellow('⚠') : getStatusIcon(step.status);
        console.log(`      ${icon} ${stepId}${attempts}`);
        if (step.error) {
          console.log(chalk.red(`        ${step.error}`));
        }
        if (step.reason) {
          console.log(chalk.gray(`        reason: ${step.reason}`));
        }
      }
    }
  }
}

function getStatusIcon(status: string): string {
  switch (status) {
    case 'completed':
      return chalk.green('✓');
    case 'in_progress':
      return chalk.cyan('→');
    case 'failed':
      return chalk.red('✗');
    case 'skipped':
      return chalk.gray('⏭');
    default:
      return chalk.gray('○');
  }
}

function getStateColor(state: string): (text: string) => string {
  switch (state) {
    case 'running':
    case 'in_progress':
      return chalk.cyan;
    case 'completed':
      return chalk.green;
    case 'failed':
      return chalk.red;
    case 'paused':
    case 'awaiting_approval':
      return chalk.yellow;
    case 'idle':
    case 'pending':
      return chalk.gray;
    default:
      return chalk.white;
  }
}

// Error handling

function handleWorkflowError(error: unknown, options: { json?: boolean }): void {
  const message = error instanceof Error ? error.message : String(error);
  if (options.json) {
    console.error(JSON.stringify({
      status: 'error',
      error: { code: 'WORKFLOW_ERROR', message },
    }));
  } else {
    console.error(chalk.red('Error:'), message);
  }
  process.exit(1);
}
