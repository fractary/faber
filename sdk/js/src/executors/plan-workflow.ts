/**
 * @fractary/faber - The Workflow Fields a Run Needs
 *
 * One list of what the workflow executor reads from a resolved workflow. The
 * plan builder writes these fields into a plan's `workflow`, and
 * `workflow-execute` reads them back, so a plan cannot lose one of them.
 */

import type { StepExecutorConfig } from './types.js';
import type {
  ResolvedWorkflow,
  StepResultHandling,
  WorkflowAutonomyConfig,
  WorkflowFileConfig,
} from '../workflow/resolver.js';

/** What `WorkflowExecutor.execute` reads from a workflow */
export interface ExecutorWorkflow {
  phases: ResolvedWorkflow['phases'];
  executor?: StepExecutorConfig;
  phase_executors?: Partial<Record<string, StepExecutorConfig>>;
  result_handling?: StepResultHandling;
  /** Workflow-level system prompt for CLI-native execution */
  prompt?: string;
  /** Default runtime configuration */
  defaults?: WorkflowFileConfig['defaults'];
  /** Per-phase runtime defaults */
  phase_defaults?: WorkflowFileConfig['phase_defaults'];
  /** Approval gates: require_approval_for, pause_before_release */
  autonomy?: WorkflowAutonomyConfig;
}

/** The fields to copy. As a Record, it does not compile when a field of ExecutorWorkflow is missing */
const EXECUTOR_WORKFLOW_FIELDS: Record<keyof ExecutorWorkflow, true> = {
  phases: true,
  executor: true,
  phase_executors: true,
  result_handling: true,
  prompt: true,
  defaults: true,
  phase_defaults: true,
  autonomy: true,
};

/**
 * Take what the workflow executor reads from a workflow, and nothing else.
 * @param workflow - A resolved workflow, or the `workflow` object of a plan
 * @returns The executor's fields, without those the workflow does not set
 */
export function toExecutorWorkflow(workflow: ExecutorWorkflow): ExecutorWorkflow {
  const fields = Object.keys(EXECUTOR_WORKFLOW_FIELDS) as Array<keyof ExecutorWorkflow>;
  return Object.fromEntries(
    fields.filter((field) => workflow[field] !== undefined).map((field) => [field, workflow[field]]),
  ) as unknown as ExecutorWorkflow;
}
