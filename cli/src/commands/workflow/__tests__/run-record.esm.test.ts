/**
 * What the runner writes matches the record's schemas in records/
 *
 * Plans come from the real plan builder, and runs from the real
 * workflow-execute command and the real eval runner. The steps are shell
 * commands: no model is called.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { jest } from '@jest/globals';
import Ajv from 'ajv';
import {
  ExecutorRegistry,
  RunStateStore,
  WorkflowExecutor,
  getPlanPath,
  loadEvalSuite,
  runEvalSuite,
  toExecutorWorkflow,
  type Executor,
  type RunState,
} from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand, EXIT_AWAITING_APPROVAL } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const SDK_VERSION: string = readJson(path.join(REPO_ROOT, 'sdk', 'js', 'package.json')).version;

const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validatePlan = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'plan.schema.json')));
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));

/** Read a plan and check that it matches the schema */
function readValidPlan(file: string) {
  const plan = readJson(file);
  validatePlan(plan);
  expect(validatePlan.errors ?? null).toBeNull();
  return plan;
}

/** Read a state file and check it: it matches the schema, and the runner signed it */
function readValidState(file: string): RunState {
  const state = readJson(file);
  validateState(state);
  expect(validateState.errors ?? null).toBeNull();
  expect(state).toMatchObject({ record_version: 1, writer: { name: 'runner', version: SDK_VERSION } });
  return state;
}

describe('the record of a run', () => {
  const originalCwd = process.cwd();
  let root: string;
  let exit: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-record-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: root });
    process.chdir(root);

    // The command ends the process with its exit code: record the code instead
    exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Build a plan for a workflow, check it against the schema, and write it where workflow-plan does */
  async function writePlan(workflow: { id: string; [field: string]: unknown }): Promise<string> {
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, `${workflow.id}.json`), JSON.stringify(workflow));
    const plan = await new AnthropicClient({}).generatePlan({
      workflow: workflow.id,
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    readValidPlan(planPath);
    return planPath;
  }

  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });

  /** The one state file beside the plan */
  function stateFile(planPath: string): string {
    const files = fs.readdirSync(path.dirname(planPath)).filter((name) => name.startsWith('state-'));
    expect(files).toHaveLength(1);
    return path.join(path.dirname(planPath), files[0]);
  }

  it('matches the schemas while the run goes on and when it completes', async () => {
    const planPath = await writePlan({
      id: 'completes',
      phases: {
        architect: { enabled: false, steps: [{ id: 'design', name: 'Design', prompt: '!false' }] },
        build: {
          enabled: true,
          steps: [
            { id: 'compile', name: 'Compile', prompt: '!true' },
            { id: 'look', name: 'Copy the state as it is now', prompt: '!cp .fractary/faber/runs/*/state-*.json during.json' },
          ],
        },
      },
    });
    await execute(planPath);

    expect(readValidState(path.join(root, 'during.json'))).toMatchObject({ status: 'in_progress', current_step_id: 'build:look' });
    const state = readValidState(stateFile(planPath));
    expect(state.status).toBe('completed');
    expect(state.phases.architect.status).toBe('skipped');
    // A shell step reports no cost: it is absent, not zero
    expect(state).not.toHaveProperty('cost_usd');
  });

  it('matches the schema when a step fails after a retry', async () => {
    const planPath = await writePlan({
      id: 'fails',
      phases: {
        build: {
          enabled: true,
          max_retries: 1,
          steps: [{ id: 'compile', name: 'Compile', prompt: '!exit 3', result_handling: { on_failure: 'retry' } }],
        },
      },
    });
    await execute(planPath);

    const state = readValidState(stateFile(planPath));
    expect(state.status).toBe('failed');
    expect(state.phases.build.steps.compile).toMatchObject({ status: 'failed', attempts: 2, error: 'Command exited with code 3' });
    expect(state.failure_recoveries?.map((recovery) => recovery.action)).toEqual(['retry', 'stop']);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it('matches the schema when the run waits for an approval, and when it is resumed', async () => {
    const planPath = await writePlan({
      id: 'waits',
      phases: {
        build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] },
        release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: '!true' }] },
      },
      autonomy: { level: 'guarded', require_approval_for: ['ship'] },
    });
    await execute(planPath);

    const waiting = readValidState(stateFile(planPath));
    expect(waiting).toMatchObject({ status: 'awaiting_approval', awaiting_approval: { phase: 'release', step_id: 'ship' } });
    expect(exit.mock.calls).toEqual([[EXIT_AWAITING_APPROVAL]]);

    await execute(planPath, '--resume', waiting.run_id, '--approve', 'ship');

    const resumed = readValidState(stateFile(planPath));
    expect(resumed).toMatchObject({ run_id: waiting.run_id, status: 'completed' });
    expect(resumed.phases.release.steps.ship.approved_at).toBeDefined();
  });

  it('matches the schema with the cost and tokens of steps and of an on_failure handler', async () => {
    const planPath = await writePlan({
      id: 'costs',
      phases: {
        build: {
          enabled: true,
          max_retries: 1,
          steps: [{ id: 'implement', name: 'Implement', prompt: 'Implement it.', result_handling: { on_failure: '/diagnose' } }],
        },
      },
    });
    const plan = readValidPlan(planPath);
    const runState = RunStateStore.create(path.dirname(planPath), {
      planId: plan.id, workId: '7', workflowId: plan.workflow.id, phases: plan.workflow.phases,
    });

    // Stands in for agent sessions: every step attempt fails, and the handler asks for a retry
    const sessions: string[] = [];
    const agent: Executor = {
      provider: 'claude-agent',
      validate: async () => ({ valid: true }),
      execute: async (prompt) => {
        const handler = prompt.startsWith('/diagnose');
        sessions.push(handler ? 'handler' : 'step');
        const block = handler
          ? { status: 'success', message: 'Diagnosed', recovery_plan: { action: 'retry', requires_approval: false } }
          : { status: 'failure', message: 'The button is missing', errors: ['no export button'] };
        return {
          output: JSON.stringify(block),
          status: 'success',
          metadata: {
            provider: 'claude-agent',
            duration_ms: 5,
            cost_usd: handler ? 0.05 : 0.1,
            tokens_used: handler ? { input: 50, output: 5 } : { input: 100, output: 10 },
          },
        };
      },
    };
    const registry = new ExecutorRegistry();
    registry.register('claude-agent', () => agent);
    await new WorkflowExecutor(registry).execute(toExecutorWorkflow(plan.workflow), { workId: '7', workingDirectory: root, runState });

    expect(sessions).toEqual(['step', 'handler', 'step', 'handler']);
    const state = readValidState(runState.statePath);
    const handled = { handler: '/diagnose', handler_status: 'success', handler_cost_usd: 0.05, handler_tokens_used: { input: 50, output: 5 } };
    expect(state).toMatchObject({
      status: 'failed',
      cost_usd: 0.3,
      tokens_used: { input: 300, output: 30 },
      phases: { build: { steps: { implement: { attempts: 2, cost_usd: 0.2, tokens_used: { input: 200, output: 20 } } } } },
      failure_recoveries: [{ ...handled, attempt: 1, action: 'retry' }, { ...handled, attempt: 2, action: 'stop' }],
    });
  });

  it.each([
    ['its id', 'Acme-Widgets', 'acme-widgets-7'],
    ['its folder, without an id', undefined, 'Acme_Widgets'],
  ])('is not begun for a plan whose ID does not fit, from %s', async (_source, id, folder) => {
    const planPath = path.join(root, '.fractary', 'faber', 'runs', folder, 'plan.json');
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    const phases = { build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!touch ran.txt' }] } };
    fs.writeFileSync(planPath, JSON.stringify({ ...(id && { id }), workflow: { id: 'simple', phases } }));
    await execute(planPath);

    const printed = jest.mocked(console.error).mock.calls.flat().join('\n');
    expect(printed).toContain(`Plan ID "${id ?? folder}" cannot name a run`);
    expect(printed).toContain(`Set "id" in ${planPath}`);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
    expect(fs.readdirSync(path.dirname(planPath))).toEqual(['plan.json']);
  });

  it('matches the schemas when an eval trial wrote it', async () => {
    const outputDir = path.join(root, 'results');
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'));
    const { trials } = await runEvalSuite(suite, { trials: 1, outputDir, workDir: path.join(root, 'work'), keepWorkspaces: true });

    const statuses = trials.map((trial) => readValidState(path.join(trial.artifacts_dir ?? '', 'state.json')).status);
    expect(statuses).toEqual(['paused', 'completed']);

    for (const { task_id: task } of trials) {
      const plan = path.join(root, 'work', task, 'trial-1', 'repo', '.fractary', 'faber', 'runs', `eval-${task}-1`, 'plan.json');
      expect(readValidPlan(plan)).toMatchObject({ id: `eval-${task}-1`, created_by: 'api' });
    }
  }, 120_000);
});
