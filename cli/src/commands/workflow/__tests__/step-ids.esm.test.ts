/**
 * Free text in a step's or a workflow's ID reaches no committed file
 *
 * Plans come from the real plan builder or are written by hand, and runs from
 * the real workflow-execute command. The steps are shell commands: no model is
 * called.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { getPlanPath, type RunState } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand } from '../index.js';

const MARKER = 'purple-walrus';
const FREE_TEXT = `Tell <b>${MARKER}</b> that it passed`;
const PLAN_ID = 'acme-widgets-7';

const disabled = { enabled: false, steps: [] };

/** A workflow with two steps in its build phase, the second with the given ID */
const workflowWith = (stepId: string, id = 'simple') => ({
  id,
  phases: {
    frame: disabled,
    architect: disabled,
    build: {
      enabled: true,
      steps: [
        { id: 'compile', name: 'Compile', prompt: '!touch ran.txt' },
        { id: stepId, name: 'Check', prompt: '!test -e fixed' },
      ],
    },
    evaluate: disabled,
    release: disabled,
  },
});

describe('an ID that is free text', () => {
  const originalCwd = process.cwd();
  let root: string;
  let exit: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-step-ids-')));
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

  /** Build a plan for the workflow. Returns the message of the error, or the plan when there is none */
  async function plan(workflow: object): Promise<unknown> {
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'simple.json'), JSON.stringify(workflow));
    return new AnthropicClient({}).generatePlan({
      workflow: 'simple',
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch: { name: 'feature/7', status: 'new' },
    }).catch((error: Error) => error.message);
  }

  /** Write a plan by hand, as no plan builder checked it */
  function writePlan(workflow: object): string {
    const planPath = getPlanPath(PLAN_ID, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify({ id: PLAN_ID, items: [{ work_id: '7' }], workflow }));
    return planPath;
  }

  const execute = (planPath: string, ...options: string[]) =>
    createWorkflowExecuteCommand().parseAsync([planPath, ...options], { from: 'user' });

  /** The text of every file of the plan's runs: the state files and event logs */
  function recorded(planPath: string): Record<string, string> {
    const dir = path.dirname(planPath);
    const files = (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((file) => /(^state-.*\.json|events\.jsonl)$/.test(file));
    return Object.fromEntries(files.map((file) => [file, fs.readFileSync(path.join(dir, file), 'utf-8')]));
  }

  const printed = (): string => jest.mocked(console.error).mock.calls.flat().join('\n');

  it('is refused by the plan builder as a step ID, by its place and not by its text', async () => {
    const message = await plan(workflowWith(FREE_TEXT));
    expect(message).toEqual(expect.stringContaining('Invalid step IDs found: step 2 of build.steps in workflow simple'));
    expect(message).not.toContain(MARKER);
  });

  it('is refused by the plan builder as a workflow ID', async () => {
    const message = await plan(workflowWith('check', FREE_TEXT));
    expect(message).toEqual(expect.stringContaining('Invalid workflow simple: its "id" is not in the form'));
    expect(message).not.toContain(MARKER);
  });

  it.each([[[]], [['--dry-run']]])('is refused by workflow-execute as a step ID before any step, with options %j', async (options) => {
    const planPath = writePlan(workflowWith(FREE_TEXT));
    await execute(planPath, ...options);

    expect(recorded(planPath)).toEqual({});
    expect(fs.readdirSync(path.dirname(planPath))).toEqual(['plan.json']);
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
    expect(printed()).toContain('The ID of step 2 of phase build cannot be in a run\'s record');
    expect(printed()).toContain('workflow-plan --force-new');
    expect(printed()).not.toContain(MARKER);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it('is refused by workflow-execute as a workflow ID before any step', async () => {
    const planPath = writePlan(workflowWith('check', FREE_TEXT));
    await execute(planPath);

    expect(recorded(planPath)).toEqual({});
    expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
    expect(printed()).toContain('The workflow\'s ID cannot be in a run\'s record');
    expect(printed()).not.toContain(MARKER);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it('does not stop a run from before this check, which is resumed under the IDs it has', async () => {
    const planPath = writePlan(workflowWith('check'));
    await execute(planPath);
    const [stateName] = Object.keys(recorded(planPath)).filter((file) => file.startsWith('state-'));
    const statePath = path.join(path.dirname(planPath), stateName);

    // The plan and the state file as they would be with free text in both IDs
    writePlan(workflowWith(FREE_TEXT, FREE_TEXT));
    const state = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as RunState;
    const { compile, check } = state.phases.build.steps;
    expect([compile.status, check.status]).toEqual(['completed', 'failed']);
    state.phases.build.steps = { compile, [FREE_TEXT]: check };
    fs.writeFileSync(statePath, JSON.stringify({ ...state, workflow_id: FREE_TEXT }));

    // Such a run had no save, which would have the other step
    execFileSync('git', ['update-ref', '-d', `refs/faber/runs/${state.run_id}`], { cwd: root });
    fs.writeFileSync(path.join(root, 'fixed'), '');
    await execute(planPath, '--resume', state.run_id);

    const resumed = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as RunState;
    expect(resumed).toMatchObject({ run_id: state.run_id, status: 'completed', workflow_id: FREE_TEXT });
    expect(resumed.phases.build.steps[FREE_TEXT]).toMatchObject({ status: 'completed', attempts: 2 });
  });
});
