/**
 * Plan command - FABER CLI planning command
 *
 * Batch workflow planning for GitHub issues
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { AnthropicClient, WorkflowPlan } from '../../lib/anthropic-client.js';
import { RepoClient } from '../../lib/repo-client.js';
import { ConfigManager } from '../../lib/config.js';
import { prompt } from '../../utils/prompt.js';
import {
  validateWorkIds,
  validateLabels,
  validateWorkflowName,
  validateSafePath,
  validatePlanId,
} from '../../utils/validation.js';
import type { LoadedFaberConfig } from '../../types/config.js';
import { getRunDir, getPlanPath, getActiveRunIdPath } from '@fractary/faber';
import { hasExistingPlan } from './existing-plan.js';
import { getPlanBranch } from './plan-branch.js';
import fs from 'fs/promises';
import path from 'path';

interface PlanOptions {
  workId?: string;
  workLabel?: string;
  workflow?: string;
  autonomy?: string;
  worktree?: boolean;
  branch?: boolean; // false with --no-branch (Commander sets `branch`, not `noBranch`)
  skipConfirm?: boolean;
  forceNew?: boolean;
  output?: string;
  json?: boolean;
  // Backlog management options
  limit?: number;
  orderBy?: string;
  orderDirection?: string;
}

interface Issue {
  id: string;
  number: number;
  title: string;
  description: string;
  labels: string[];
  url: string;
  state: string;
  workflow?: string; // Extracted workflow label
  createdAt?: string; // Issue creation date
  updatedAt?: string; // Issue last update date
}

interface PlanResult {
  issue: Issue;
  planId: string;
  branch: string;
  worktree: string;
  error?: string;
}

/**
 * Create the plan command
 */
export function createPlanCommand(): Command {
  return new Command('workflow-plan')
    .description('Plan workflows for GitHub issues')
    .argument('[work-id]', 'Work item ID (e.g., "258")')
    .option('--work-id <ids>', 'Comma-separated list of work item IDs (deprecated: use positional argument)')
    .option('--work-label <labels>', 'Comma-separated label filters (e.g., "workflow:etl,status:approved")')
    .option('--workflow <name>', 'Override workflow (default: read from issue "workflow:*" label)')
    .option('--autonomy <level>', 'Override autonomy level (guarded|autonomous)')
    .option('--worktree', 'Create a git worktree for this workflow (overrides config)')
    .option('--no-branch', 'Skip branch creation')
    .option('--skip-confirm', 'Skip confirmation prompt (use with caution)')
    .option('--output <format>', 'Output format: text|json|yaml', 'text')
    .option('--json', 'Output as JSON (shorthand for --output json)')
    .option('--limit <n>', 'Maximum number of issues to plan', parseInt)
    .option('--order-by <strategy>', 'Order issues by: priority|created|updated (default: none)', 'none')
    .option('--force-new', 'Force new plan generation even if a plan already exists')
    .option('--order-direction <dir>', 'Order direction: asc|desc (default: desc)', 'desc')
    .action(async (workId: string | undefined, options: PlanOptions) => {
      try {
        // Merge positional argument into options (positional takes precedence)
        if (workId && !options.workId) {
          options.workId = workId;
        }
        await executePlanCommand(options);
      } catch (error) {
        handlePlanError(error, options);
      }
    });
}

/**
 * Main execution logic for plan command
 */
async function executePlanCommand(options: PlanOptions): Promise<void> {
  const outputFormat = options.json ? 'json' : options.output || 'text';

  // Validate arguments
  if (!options.workId && !options.workLabel) {
    throw new Error('Either --work-id or --work-label must be provided');
  }

  if (options.workId && options.workLabel) {
    throw new Error('Cannot use both --work-id and --work-label at the same time');
  }

  // Validate backlog management options
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit <= 0) {
      throw new Error('--limit must be a positive integer');
    }
    if (options.limit > 100) {
      throw new Error('--limit cannot exceed 100');
    }
  }

  if (options.orderBy && options.orderBy !== 'none') {
    const validOrderBy = ['priority', 'created', 'updated'];
    if (!validOrderBy.includes(options.orderBy)) {
      throw new Error(`--order-by must be one of: ${validOrderBy.join(', ')}, or 'none'`);
    }
  }

  if (options.orderDirection) {
    const validDirections = ['asc', 'desc'];
    if (!validDirections.includes(options.orderDirection)) {
      throw new Error(`--order-direction must be one of: ${validDirections.join(', ')}`);
    }
  }

  // Initialize clients
  const config = await ConfigManager.load();
  const repoClient = await RepoClient.create(config);
  const anthropicClient = new AnthropicClient(config);

  if (outputFormat === 'text') {
    console.log(chalk.blue('FABER CLI - Workflow Planning'));
    console.log(chalk.gray('═'.repeat(50)));
  }

  // Step 1: Fetch issues from GitHub
  if (outputFormat === 'text') {
    console.log(chalk.cyan('\n→ Fetching issues from GitHub...'));
  }

  let issues: Issue[];
  try {
    if (options.workId) {
      // Validate work IDs before fetching
      const ids = validateWorkIds(options.workId);
      issues = await repoClient.fetchIssues(ids);
      if (outputFormat === 'text') {
        console.log(chalk.green(`  ✓ Fetched ${issues.length} issue(s) by ID`));
      }
    } else if (options.workLabel) {
      // Validate labels before searching
      const labels = validateLabels(options.workLabel);
      issues = await repoClient.searchIssues(labels);
      if (outputFormat === 'text') {
        console.log(chalk.green(`  ✓ Found ${issues.length} issue(s) matching labels`));
      }
    } else {
      throw new Error('No issues to process');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('not yet implemented')) {
      if (outputFormat === 'text') {
        console.log(chalk.yellow('\n⚠️  fractary-repo commands not yet available'));
        console.log(chalk.gray('   This command requires fractary-repo plugin implementation.'));
        console.log(chalk.gray('   See SPEC-00030-FRACTARY-REPO-ENHANCEMENTS.md'));
      } else {
        console.log(JSON.stringify({
          status: 'error',
          error: {
            code: 'DEPENDENCY_NOT_AVAILABLE',
            message: 'fractary-repo commands not yet implemented',
            details: 'See SPEC-00030-FRACTARY-REPO-ENHANCEMENTS.md',
          },
        }, null, 2));
      }
      return;
    }
    throw error;
  }

  if (issues.length === 0) {
    if (outputFormat === 'text') {
      console.log(chalk.yellow('\n⚠️  No issues found'));
    } else {
      console.log(JSON.stringify({ status: 'success', issues: [], message: 'No issues found' }, null, 2));
    }
    return;
  }

  // Auto-create priority labels if using priority ordering and labels don't exist
  if (options.orderBy === 'priority') {
    const { ensurePriorityLabels } = await import('../../utils/labels.js');
    const priorityLabelPrefix = config.backlog_management?.priority_config?.label_prefix || 'priority';

    // Try to ensure labels exist (quiet mode - won't spam console)
    const labelsEnsured = await ensurePriorityLabels(priorityLabelPrefix, true);

    if (outputFormat === 'text' && labelsEnsured) {
      console.log(chalk.gray(`\n→ Priority labels are ready (using prefix: ${priorityLabelPrefix})`));
    }
  }

  // Apply ordering if requested
  if (options.orderBy && options.orderBy !== 'none') {
    const { sortIssues } = await import('../../utils/sorting.js');

    // Load priority label prefix from config (with fallback)
    const priorityLabelPrefix = config.backlog_management?.priority_config?.label_prefix || 'priority';

    const originalCount = issues.length;
    issues = sortIssues(issues, {
      orderBy: options.orderBy as 'priority' | 'created' | 'updated',
      direction: (options.orderDirection || 'desc') as 'asc' | 'desc',
      priorityConfig: {
        labelPrefix: priorityLabelPrefix,
      }
    });

    if (outputFormat === 'text') {
      console.log(chalk.blue(`\n→ Sorted ${originalCount} issue(s) by ${options.orderBy} (${options.orderDirection || 'desc'})`));
    }
  }

  // Apply limit if specified
  if (options.limit && issues.length > options.limit) {
    const totalFound = issues.length;
    issues = issues.slice(0, options.limit);

    if (outputFormat === 'text') {
      console.log(chalk.yellow(`→ Limiting to top ${options.limit} issue(s) (found ${totalFound})`));
    }
  }

  // Step 2: Extract workflows from labels or prompt user
  if (outputFormat === 'text') {
    console.log(chalk.cyan('\n→ Identifying workflows...'));
  }

  const availableWorkflows = await loadAvailableWorkflows(config);
  const issuesWithWorkflows = await assignWorkflows(issues, availableWorkflows, options, outputFormat);

  // Step 3: Show confirmation prompt
  if (!options.skipConfirm) {
    const confirmed = await showConfirmationPrompt(issuesWithWorkflows, config, options, outputFormat);
    if (!confirmed) {
      if (outputFormat === 'text') {
        console.log(chalk.yellow('\n✖ Planning cancelled'));
      } else {
        console.log(JSON.stringify({ status: 'cancelled', message: 'User cancelled planning' }, null, 2));
      }
      return;
    }
  }

  // Step 4: Plan each issue
  if (outputFormat === 'text') {
    console.log(chalk.cyan('\n→ Planning workflows...'));
    process.stdout.write(''); // Force flush
  }

  const results: PlanResult[] = [];

  for (const issue of issuesWithWorkflows) {
    if (outputFormat === 'text') {
      console.log(chalk.gray(`\n[${results.length + 1}/${issuesWithWorkflows.length}] Issue #${issue.number}: ${issue.title}`));
      process.stdout.write(''); // Force flush
    }

    try {
      const result = await planSingleIssue(issue, config, repoClient, anthropicClient, options, outputFormat);
      results.push(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (outputFormat === 'text') {
        console.log(chalk.red(`  ✗ Error: ${errorMessage}`));
      }
      results.push({
        issue,
        planId: '',
        branch: '',
        worktree: '',
        error: errorMessage,
      });
    }
  }

  // Step 5: Output summary
  if (outputFormat === 'json') {
    console.log(JSON.stringify({
      status: 'success',
      total: results.length,
      successful: results.filter(r => !r.error).length,
      failed: results.filter(r => r.error).length,
      results,
    }, null, 2));
  } else {
    outputTextSummary(results);
  }
}

/**
 * Load available workflow configurations
 */
async function loadAvailableWorkflows(config: LoadedFaberConfig): Promise<string[]> {
  const workflowDir = config.workflow?.config_path || './plugins/faber/config/workflows';
  try {
    const files = await fs.readdir(workflowDir);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => path.basename(f, '.json'));
  } catch (error) {
    // Default workflows if directory doesn't exist
    return ['core', 'etl', 'bugfix', 'feature'];
  }
}

/**
 * Assign workflows to issues (extract from labels or prompt user)
 */
async function assignWorkflows(
  issues: Issue[],
  availableWorkflows: string[],
  options: PlanOptions,
  outputFormat: string
): Promise<Issue[]> {
  const issuesWithWorkflows: Issue[] = [];

  for (const issue of issues) {
    let workflow = options.workflow; // Command-line override

    // Validate workflow override if provided
    if (workflow) {
      validateWorkflowName(workflow);
    }

    if (!workflow) {
      // Extract from issue labels - support both 'workflow:' and 'faber-workflow:' prefixes
      const workflowLabel = issue.labels.find(label =>
        label.startsWith('workflow:') || label.startsWith('faber-workflow:')
      );
      if (workflowLabel) {
        workflow = workflowLabel
          .replace(/^workflow:/, '')
          .replace(/^faber-workflow:/, '');
        // Validate extracted workflow name
        validateWorkflowName(workflow);
      }
    }

    if (!workflow) {
      // Prompt user
      if (outputFormat === 'text') {
        console.log(chalk.yellow(`\n⚠️  Issue #${issue.number} is missing a workflow label:`));
        console.log(chalk.gray(`    ${issue.title}`));
        console.log(chalk.gray(`    Available workflows: ${availableWorkflows.join(', ')}`));

        workflow = await prompt(`    Select workflow for this issue [${availableWorkflows[0]}]: `);
        if (!workflow) {
          workflow = availableWorkflows[0];
        }

        if (!availableWorkflows.includes(workflow)) {
          throw new Error(`Invalid workflow: ${workflow}. Available: ${availableWorkflows.join(', ')}`);
        }
      } else {
        throw new Error(`Issue #${issue.number} is missing workflow label and interactive prompts are disabled in JSON mode`);
      }
    }

    issuesWithWorkflows.push({ ...issue, workflow });
  }

  if (outputFormat === 'text') {
    console.log(chalk.green(`  ✓ All issues have workflows assigned`));
  }

  return issuesWithWorkflows;
}

/**
 * Show confirmation prompt before planning
 */
async function showConfirmationPrompt(
  issues: Issue[],
  config: LoadedFaberConfig,
  options: PlanOptions,
  outputFormat: string
): Promise<boolean> {
  if (outputFormat !== 'text') {
    return true; // Skip in JSON mode
  }

  const createWorktree = shouldCreateWorktree(options, config);

  console.log(chalk.cyan('\n📋 Will plan workflows for the following issues:\n'));

  for (const issue of issues) {
    const { organization, project } = getRepoInfoFromConfig(config);
    const branch = getPlanBranch(issue.number, createWorktree || shouldCreateBranch(options), process.cwd());

    console.log(chalk.bold(`#${issue.number}: ${issue.title}`));
    console.log(chalk.gray(`  Workflow: ${issue.workflow}`));
    console.log(chalk.gray(`  Branch: ${branch?.name ?? 'none checked out'}`));
    if (createWorktree) {
      const worktree = `~/.claude-worktrees/${organization}-${project}-${issue.number}`;
      console.log(chalk.gray(`  Worktree: ${worktree}`));
    }
    console.log();
  }

  const response = await prompt('Proceed? [Y/n]: ');
  return !response || response.toLowerCase() === 'y' || response.toLowerCase() === 'yes';
}

/**
 * Determine whether to create a worktree based on CLI flag and config
 */
function shouldCreateWorktree(options: PlanOptions, config: LoadedFaberConfig): boolean {
  // Explicit CLI flag always wins
  if (options.worktree === true) return true;
  // Config setting is the default authority
  if (config.worktree?.enabled === true) return true;
  // Default: no worktree
  return false;
}

/**
 * Whether to create the work item's branch: yes unless --no-branch was passed
 */
export function shouldCreateBranch(options: PlanOptions): boolean {
  return options.branch !== false;
}

/**
 * Plan a single issue
 */
async function planSingleIssue(
  issue: Issue,
  config: LoadedFaberConfig,
  repoClient: RepoClient,
  anthropicClient: AnthropicClient,
  options: PlanOptions,
  outputFormat: string
): Promise<PlanResult> {
  const { organization, project } = getRepoInfoFromConfig(config);
  const worktree = `~/.claude-worktrees/${organization}-${project}-${issue.number}`;
  const createWorktree = shouldCreateWorktree(options, config);
  // Without a branch or a worktree of its own, the work happens on the branch
  // checked out here, where the plan is written
  const planBranch = getPlanBranch(issue.number, createWorktree || shouldCreateBranch(options), process.cwd());
  const branch = planBranch?.name ?? '';

  // Create branch without checking it out (so it won't conflict with worktree creation)
  if (shouldCreateBranch(options)) {
    if (outputFormat === 'text') {
      console.log(chalk.gray(`  → Creating branch: ${branch}...`));
      process.stdout.write(''); // Force flush
    }
    // Use git branch instead of checkout to avoid switching the main repo
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);
    try {
      await execAsync(`git branch ${branch} 2>/dev/null || true`);
    } catch (error) {
      // Branch might already exist, that's ok
    }
  }

  // Create worktree (only when explicitly opted in via flag or config)
  let worktreePath = createWorktree ? worktree : process.cwd();
  if (createWorktree) {
    if (outputFormat === 'text') {
      console.log(chalk.gray(`  → Creating worktree: ${worktree}...`));
      process.stdout.write(''); // Force flush
    }

    try {
      const worktreeResult = await repoClient.createWorktree({
        workId: issue.number.toString(),
        path: worktree,
      });
      worktreePath = worktreeResult.absolute_path;
    } catch (error) {
      // If worktree already exists, try to use it
      // Check for both "already exists" and exit code 128 which indicates the path exists
      if (error instanceof Error &&
          (error.message.includes('already exists') ||
           error.message.includes('exit code 128') ||
           error.message.includes(`'${worktree}'`) ||
           error.message.includes(worktree.replace('~', (await import('os')).homedir())))) {
        if (outputFormat === 'text') {
          console.log(chalk.yellow(`  ⚠️  Worktree already exists, using existing worktree`));
        }
        const expandedPath = worktree.startsWith('~')
          ? worktree.replace('~', (await import('os')).homedir())
          : worktree;
        worktreePath = path.resolve(expandedPath);
      } else {
        throw error;
      }
    }

    // Clean up worktree-local state that may have been copied from source branch.
    // .active-run-id tracks the active run in a specific worktree and should not
    // carry over to new worktrees (causes false conflict detection in workflow-run).
    try {
      const activeRunIdInWorktree = getActiveRunIdPath(worktreePath);
      await fs.unlink(activeRunIdInWorktree).catch(() => {});
    } catch {
      // Non-fatal: if cleanup fails, workflow-run will handle conflict detection
    }
  }

  // Reuse this work item's plan if it already has one (unless --force-new).
  // Only the work item's own plan counts: the runs directory also holds
  // the plans of other work items when run history is committed.
  if (!options.forceNew) {
    const existingPlanId = await anthropicClient.getPlanId(issue.number);
    validatePlanId(existingPlanId);
    const existingPlanPath = getPlanPath(existingPlanId, worktreePath);
    if (await hasExistingPlan(existingPlanPath, issue.number.toString())) {
      if (outputFormat === 'text') {
        console.log(chalk.yellow(`  ⚠️  Plan already exists: ${existingPlanId} — skipping (use --force-new to regenerate)`));
      }
      return {
        issue,
        planId: existingPlanId,
        branch,
        worktree: worktreePath,
      };
    }
  }

  // Generate deterministic plan from resolved workflow
  if (outputFormat === 'text') {
    console.log(chalk.gray('  → Generating plan...'));
    process.stdout.write(''); // Force flush
  }

  const plan = await anthropicClient.generatePlan({
    workflow: issue.workflow!,
    issueTitle: issue.title,
    issueDescription: issue.description,
    issueNumber: issue.number,
    branch: planBranch,
  });

  // Apply autonomy override if provided (takes precedence over workflow-level autonomy)
  if (options.autonomy) {
    plan.autonomy = options.autonomy;
  }

  const planId = plan.id;

  // Write plan to worktree (or project root when no worktree)
  {
    // Validate plan ID format (prevent path traversal via malicious plan IDs)
    validatePlanId(planId);

    const runDir = getRunDir(planId, worktreePath);
    await fs.mkdir(runDir, { recursive: true });

    const planPath = getPlanPath(planId, worktreePath);

    await fs.writeFile(planPath, JSON.stringify(plan, null, 2));

    if (outputFormat === 'text') {
      console.log(chalk.gray(`  → Plan written to ${planPath}`));
    }
  }

  // Generate detailed comment for GitHub issue
  const planSummary = generatePlanComment(plan, issue.workflow!, worktreePath, planId, issue.number);

  // Update GitHub issue: post comment, then try to add label separately
  // (posting comment and adding label in a single updateIssue call caused
  // duplicate comments when the label didn't exist, because the comment was
  // already created before addLabels failed, and the retry re-posted it)
  if (outputFormat === 'text') {
    console.log(chalk.gray(`  → Updating GitHub issue...`));
  }
  // Post comment first (essential operation)
  await repoClient.updateIssue({
    id: issue.number.toString(),
    comment: planSummary,
  });

  // Try to ensure faber:planned label exists, create if needed (non-fatal)
  try {
    const { labelExists, createLabel } = await import('../../utils/labels.js');
    const exists = await labelExists('faber:planned');
    if (!exists) {
      await createLabel({ name: 'faber:planned', description: 'FABER workflow planned', color: '0e8a16' });
    }
    await repoClient.updateIssue({
      id: issue.number.toString(),
      addLabel: 'faber:planned',
    });
  } catch (error) {
    if (outputFormat === 'text') {
      console.log(chalk.yellow(`  ⚠️  Could not add 'faber:planned' label: ${error instanceof Error ? error.message : 'Unknown error'}`));
    }
  }

  if (outputFormat === 'text') {
    console.log(chalk.green(`  ✓ Plan: ${planId}`));
  }

  return {
    issue,
    planId,
    branch,
    worktree: worktreePath,
  };
}

/**
 * Generate a detailed plan comment for GitHub issue
 */
function generatePlanComment(plan: WorkflowPlan, workflow: string, worktreePath: string, planId: string, issueNumber: number): string {
  let comment = `🤖 **Workflow Plan Created**\n\n`;
  comment += `**Plan ID:** \`${planId}\`\n`;
  comment += `**Workflow:** \`${workflow}\`\n`;

  // Add workflow inheritance chain if available
  if (plan.workflow?.inheritance_chain?.length > 1) {
    comment += `**Inheritance:** ${plan.workflow.inheritance_chain.join(' → ')}\n`;
  }

  comment += `**Autonomy:** \`${plan.autonomy || 'guarded'}\`\n`;
  comment += `\n---\n\n`;

  // Add plan summary by phase (workflow.phases is an object keyed by phase name)
  if (plan.workflow?.phases) {
    comment += `### Workflow Phases\n\n`;
    const phaseOrder = ['frame', 'architect', 'build', 'evaluate', 'release'];

    phaseOrder.forEach((phaseName, index) => {
      const phase = (plan.workflow.phases as any)[phaseName];
      if (!phase) return;

      const enabled = phase.enabled !== false;
      const statusIcon = enabled ? '✅' : '⏭️';
      comment += `**${index + 1}. ${phaseName}** ${statusIcon}${!enabled ? ' *(skipped)*' : ''}\n\n`;

      if (phase.description) {
        comment += `*${phase.description}*\n\n`;
      }

      // Show all step arrays: pre_steps, steps, post_steps
      const allSteps = [
        ...(phase.pre_steps || []),
        ...(phase.steps || []),
        ...(phase.post_steps || []),
      ];

      if (allSteps.length > 0) {
        allSteps.forEach((step: any) => {
          comment += `  - **${step.id}**`;
          if (step.name) {
            comment += ` — ${step.name}`;
          }
          comment += `\n`;
        });
      }
      comment += `\n`;
    });
  }

  comment += `---\n\n`;
  comment += `### Plan Location\n\n`;
  const planPath = `${worktreePath}/.fractary/faber/runs/${planId}/plan.json`;
  comment += `| File | Path |\n`;
  comment += `|------|------|\n`;
  comment += `| Plan | \`${planPath}\` |\n\n`;
  comment += `### Next Steps\n\n`;
  comment += `Execute the workflow plan:\n\n`;
  comment += `\`\`\`bash\n`;
  comment += `cd ${worktreePath}\n`;
  comment += `claude\n`;
  comment += `# Then in Claude Code:\n`;
  comment += `/fractary-faber-workflow-run ${issueNumber}\n`;
  comment += `\`\`\`\n`;

  return comment;
}

/**
 * Get repository info from config
 */
function getRepoInfoFromConfig(config: LoadedFaberConfig): { organization: string; project: string } {
  return {
    organization: config.github?.organization || 'unknown',
    project: config.github?.project || 'unknown',
  };
}

/**
 * Output text summary
 */
function outputTextSummary(results: PlanResult[]): void {
  console.log(chalk.cyan('\n' + '═'.repeat(50)));

  const successful = results.filter(r => !r.error);
  const failed = results.filter(r => r.error);

  if (successful.length > 0) {
    console.log(chalk.green(`\n✓ Planned ${successful.length} workflow(s) successfully:\n`));

    successful.forEach((result, index) => {
      console.log(chalk.bold(`[${index + 1}/${successful.length}] Issue #${result.issue.number}: ${result.issue.title}`));
      console.log(chalk.gray(`      Workflow: ${result.issue.workflow}`));
      console.log(chalk.gray(`      Plan: ${result.planId}`));
      console.log(chalk.gray(`      Branch: ${result.branch}`));
      console.log(chalk.gray(`      Worktree: ${result.worktree}`));
      console.log();
      console.log(chalk.cyan('      To execute:'));
      console.log(chalk.gray(`        cd ${result.worktree} && claude`));
      console.log(chalk.gray(`        /fractary-faber-workflow-run ${result.issue.number}`));
      console.log();
    });
  }

  if (failed.length > 0) {
    console.log(chalk.red(`\n✗ Failed to plan ${failed.length} workflow(s):\n`));

    failed.forEach((result, index) => {
      console.log(chalk.bold(`[${index + 1}/${failed.length}] Issue #${result.issue.number}: ${result.issue.title}`));
      console.log(chalk.red(`      Error: ${result.error}`));
      console.log();
    });
  }
}

/**
 * Error handling
 */
function handlePlanError(error: unknown, options: PlanOptions): void {
  const message = error instanceof Error ? error.message : String(error);
  const outputFormat = options.json ? 'json' : options.output || 'text';

  if (outputFormat === 'json') {
    console.error(JSON.stringify({
      status: 'error',
      error: { code: 'PLAN_ERROR', message },
    }));
  } else {
    console.error(chalk.red('Error:'), message);
  }
  process.exit(1);
}
