/**
 * Tests for the plan builder: what a plan records, and that it matches the plan schema
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Ajv from 'ajv';
import { AnthropicClient, type WorkflowPlan } from '../anthropic-client.js';

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const step = (id: string) => ({ id, name: id, prompt: '!true' });

/** What the executor reads from a workflow, besides its phases: every field is set */
const EXECUTOR_FIELDS = {
  autonomy: {
    level: 'guarded',
    description: 'Ask before shipping',
    require_approval_for: ['ship'],
    pause_before_release: true,
    overrides: { release: 'assisted' },
  },
  defaults: {
    prompt: 'Read the work item first.',
    model: 'claude-sonnet-5',
    harness: 'claude-code',
    max_turns: 10,
    max_budget_usd: 2.5,
    allowed_tools: ['Read'],
    skills: ['widget-builder'],
    mcp: { tracker: { command: 'tracker-mcp', args: ['--stdio'] } },
    permission_mode: 'acceptEdits',
  },
  phase_defaults: { evaluate: { prompt: 'Change no files.', permission_mode: 'plan' } },
  result_handling: { on_success: 'continue', on_warning: 'continue', on_failure: 'stop' },
  prompt: 'Keep changes small.',
  executor: { provider: 'openai-compatible', model: 'llama3', base_url: 'http://localhost:11434/v1', temperature: 0 },
  phase_executors: { evaluate: { provider: 'claude', max_tokens: 4000 } },
};

const WORKFLOW = {
  id: 'complete',
  phases: { build: { steps: [step('compile')] }, release: { steps: [step('ship')] } },
  ...EXECUTOR_FIELDS,
};

describe('AnthropicClient.generatePlan', () => {
  const originalCwd = process.cwd();
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faber-plan-builder-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: root });
    const workflows = path.join(root, '.fractary', 'faber', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'complete.json'), JSON.stringify(WORKFLOW));
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function generatePlan(branch: { name: string; status: 'new' | 'ready' } | undefined): Promise<WorkflowPlan> {
    return new AnthropicClient({}).generatePlan({
      workflow: 'complete',
      issueTitle: 'Add an export button',
      issueDescription: '',
      issueNumber: 7,
      branch,
    });
  }

  function planValidator() {
    const schema = JSON.parse(fs.readFileSync(path.join(CLI_ROOT, 'schemas', 'plan.schema.json'), 'utf-8'));
    return new Ajv({ strict: false, validateFormats: false }).compile(schema);
  }

  it('carries every workflow field the executor reads', async () => {
    const plan = await generatePlan({ name: 'feature/7', status: 'new' });

    expect(plan.workflow).toMatchObject(EXECUTOR_FIELDS);
    expect(plan.workflow.phases.build.steps.map((s) => s.id)).toEqual(['compile']);
    expect(plan.autonomy).toBe('guarded');
  });

  it('records the version in the CLI\'s package.json', async () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(CLI_ROOT, 'package.json'), 'utf-8'));

    expect((await generatePlan({ name: 'feature/7', status: 'new' })).cli_version).toBe(version);
  });

  it('records the branch its caller gives', async () => {
    const branch = { name: 'topic/export', status: 'ready' as const };

    expect((await generatePlan(branch)).items[0].branch).toEqual(branch);
    expect((await generatePlan(undefined)).items[0].branch).toBeUndefined();
  });

  it('matches the plan schema with every field set, as written to disk', async () => {
    const validate = planValidator();
    const plan = JSON.parse(JSON.stringify(await generatePlan({ name: 'feature/7', status: 'new' })));

    validate(plan);
    expect(validate.errors).toBeNull();
  });

  it.each([
    ['autonomy', { require_approval_for: 'ship' }],
    ['defaults', { max_turns: 'ten' }],
    ['phase_defaults', { evaluate: { allowed_tools: 'Read' } }],
    ['result_handling', { on_failure: 1 }],
    ['prompt', ['Keep changes small.']],
    ['executor', { model: 'llama3' }],
    ['phase_executors', { evaluate: { model: 'llama3' } }],
  ])('has a schema that rejects a malformed workflow.%s', async (field, value) => {
    const plan = JSON.parse(JSON.stringify(await generatePlan({ name: 'feature/7', status: 'new' })));
    plan.workflow[field] = value;

    expect(planValidator()(plan)).toBe(false);
  });
});
