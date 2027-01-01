/**
 * @fractary/faber - State Module
 *
 * Workflow state persistence and recovery.
 */

export { StateManager } from './manager.js';
export { SessionManager } from './session.js';
export { RunStateStore } from './run-state.js';
export type {
  RunState,
  RunRecord,
  RunWriter,
  RunTimestamp,
  RunStatus,
  RunPhaseState,
  RunPhaseStatus,
  RunStepState,
  RunStepStatus,
  RunPlanInfo,
  RunStepOutcome,
  RunStateStoreOptions,
  RunApprovalWait,
  RunFailureRecovery,
  RunTokens,
} from './run-state.js';
export type {
  RunEvent,
  RunEventType,
  RunEventMetadata,
  RunEventError,
  RunErrorCode,
  RunWarningCode,
  RunApprovalReason,
  RunRetryReason,
  RunStepDecidedBy,
} from './run-events.js';
export { WORKFLOW_ID_FORM, workflowIdForEvent } from './run-events.js';
export { RunDetail } from './run-detail.js';
export type { RunDetailOptions } from './run-detail.js';
export type { SessionContext, LoadSessionOptions, SaveSessionOptions } from './session.js';
export * from './types.js';
