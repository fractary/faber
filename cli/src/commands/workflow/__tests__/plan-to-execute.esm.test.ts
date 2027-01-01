/**
 * A plan carries what the executor reads
 *
 * Builds a plan with the real plan builder and runs it with the real
 * workflow-execute command, so the two sides cannot drift apart. The steps are
 * shell commands: no model is called.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { getPlanPath, type RunState } from '@fractary/faber';
import { AnthropicClient } from '../../../lib/anthropic-client.js';
import { createWorkflowExecuteCommand, EXIT_AWAITING_APPROVAL } from '../index.js';

/** A project workflow whose release step needs a person's approval */
const GATED_WORKFLOW = {
  id: 'gated',
  phases: {
    build: { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] },
    evaluate: { enabled: true, steps: [{ id: 'check', name: 'Check', prompt: '!true' }] },
    release: { enabled: true, steps: [{ id: 'ship', name: 'Ship', prompt: '!touch shipped.txt' }] },
  },
  autonomy: { level: 'guarded', require_approval_for: ['ship'] },
};

describe('a plan from the plan builder, run by workflow-execute', () => {
  const originalCwd = process.cwd();
  let root: string;
  let exit: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-plan-to-execute-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: root });
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'gated.json'), JSON.stringify(GATED_WORKFLOW));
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

  it('stops before a step listed in autonomy.require_approval_for', async () => {
    const builder = new AnthropicClient({ github: { organization: 'acme', project: 'widgets' } });
    const plan = await builder.generatePlan({
      workflow: 'gated',
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch: { name: 'feature/7', status: 'new' },
    });
    const planPath = getPlanPath(plan.id, root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));

    await createWorkflowExecuteCommand().parseAsync([planPath], { from: 'user' });

    const stateFiles = fs.readdirSync(path.dirname(planPath)).filter((name) => name.startsWith('state-'));
    expect(stateFiles).toHaveLength(1);
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(planPath), stateFiles[0]), 'utf-8')) as RunState;
    expect(state.status).toBe('awaiting_approval');
    expect(state.awaiting_approval).toMatchObject({ phase: 'release', step_id: 'ship' });
    expect(state.phases.build.steps.compile.status).toBe('completed');
    expect(state.phases.evaluate.steps.check.status).toBe('completed');
    expect(state.phases.release.steps.ship.status).toBe('pending');
    expect(exit.mock.calls).toEqual([[EXIT_AWAITING_APPROVAL]]);
    expect(fs.existsSync(path.join(root, 'shipped.txt'))).toBe(false);
  });

  it("prints a failed step's output, which the state file does not hold", async () => {
    const step = { id: 'compile', name: 'Compile', prompt: '!echo purple-walrus >&2; exit 3' };
    const disabled = { enabled: false, steps: [] };
    const phases = { frame: disabled, architect: disabled, build: { enabled: true, steps: [step] }, evaluate: disabled, release: disabled };
    const planPath = getPlanPath('acme-widgets-8', root);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify({ id: 'acme-widgets-8', items: [{ work_id: '8' }], workflow: { id: 'one-step', phases } }));

    await createWorkflowExecuteCommand().parseAsync([planPath], { from: 'user' });

    const printed = jest.mocked(console.log).mock.calls.flat().join('\n');
    expect(printed).toContain('error: Command exited with code 3: purple-walrus');
    const stateFile = fs.readdirSync(path.dirname(planPath)).find((name) => name.startsWith('state-')) ?? '';
    expect(fs.readFileSync(path.join(path.dirname(planPath), stateFile), 'utf-8')).not.toContain('purple-walrus');
  });
});
