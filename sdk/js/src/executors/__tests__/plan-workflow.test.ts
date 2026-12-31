/**
 * @fractary/faber - Executor Workflow Fields Tests
 */

import { toExecutorWorkflow } from '../plan-workflow.js';
import type { ExecutorWorkflow } from '../plan-workflow.js';
import type { ResolvedPhase, ResolvedWorkflow } from '../../workflow/resolver.js';

const phase: ResolvedPhase = { enabled: true, steps: [{ id: 'compile', name: 'Compile', prompt: '!true' }] };
const phases: ResolvedWorkflow['phases'] = {
  frame: phase,
  architect: phase,
  build: phase,
  evaluate: phase,
  release: phase,
};

/** Every field the executor reads, set */
const executorFields: Required<ExecutorWorkflow> = {
  phases,
  executor: { provider: 'openai', model: 'gpt-4o' },
  phase_executors: { evaluate: { provider: 'claude' } },
  result_handling: { on_failure: 'stop' },
  prompt: 'Keep changes small.',
  defaults: { model: 'claude-sonnet-5', max_turns: 10 },
  phase_defaults: { evaluate: { permission_mode: 'plan' } },
  autonomy: { level: 'guarded', require_approval_for: ['ship'], pause_before_release: true },
};

describe('toExecutorWorkflow', () => {
  it('takes every field the executor reads from a resolved workflow, and no other', () => {
    const resolved: ResolvedWorkflow = {
      id: 'gated',
      description: 'A gated workflow',
      inheritance_chain: ['gated'],
      skipped_steps: ['lint'],
      context: { global: 'Use strict mode.' },
      ...executorFields,
    };

    expect(toExecutorWorkflow(resolved)).toEqual(executorFields);
  });

  it('leaves out fields that are not set', () => {
    const result = toExecutorWorkflow({ phases, autonomy: undefined, prompt: undefined });

    expect(Object.keys(result)).toEqual(['phases']);
  });

  it('gives the same fields after a plan is written and read back', () => {
    const planWorkflow = { id: 'gated', inheritance_chain: ['gated'], ...toExecutorWorkflow(executorFields) };

    expect(toExecutorWorkflow(JSON.parse(JSON.stringify(planWorkflow)))).toEqual(executorFields);
  });
});
