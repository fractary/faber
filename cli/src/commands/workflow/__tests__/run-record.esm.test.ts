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
import { getPlanPath, loadEvalSuite, runEvalSuite, type RunState } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand, EXIT_AWAITING_APPROVAL } from '../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'));
const SDK_VERSION: string = readJson(path.join(REPO_ROOT, 'sdk', 'js', 'package.json')).version;

const ajv = new Ajv({ strict: true, allowUnionTypes: true, validateFormats: false });
const validatePlan = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'plan.schema.json')));
const validateState = ajv.compile(readJson(path.join(REPO_ROOT, 'records', 'schemas', 'state.schema.json')));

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
    validatePlan(readJson(planPath));
    expect(validatePlan.errors ?? null).toBeNull();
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

  it('matches the schema when an eval trial wrote it', async () => {
    const outputDir = path.join(root, 'results');
    const suite = loadEvalSuite(path.join(REPO_ROOT, 'evals', 'fixtures'));
    const { trials } = await runEvalSuite(suite, { trials: 1, outputDir });

    const statuses = trials.map((trial) => readValidState(path.join(trial.artifacts_dir ?? '', 'state.json')).status);
    expect(statuses).toEqual(['paused', 'completed']);
  }, 120_000);
});
