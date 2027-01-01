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
  RunStepRole,
  RunStepKind,
  RunHarness,
  RunHash,
  RunStepGiven,
  RunGivenCommand,
  RunContextFile,
  RunStepDetail,
  RunArchivedAttempt,
  RunDetailArchiveStop,
} from './run-state.js';
export type {
  RunEvent,
  RunEventType,
  RunEventMetadata,
  RunEventError,
  RunErrorCode,
  RunWarningCode,
  RunArchiveReason,
  RunApprovalReason,
  RunRetryReason,
  RunStepDecidedBy,
} from './run-events.js';
export type { RunFactField, RunFacts, RunPlugin, RunStepFacts, RunStepLoaded } from './run-facts.js';
export { WORKFLOW_ID_FORM, workflowIdForEvent } from './run-events.js';
export { RunDetail } from './run-detail.js';
export { mayNameApprover } from './approver-name.js';
export type { RunDetailLog, RunDetailOptions } from './run-detail.js';
export type { RunDetailArchive, RunDetailArchiveOutcome, RunDetailStorage } from './run-detail-archive.js';
export { readDetailArchive } from './detail-archive-source.js';
export type { SessionContext, LoadSessionOptions, SaveSessionOptions } from './session.js';
export * from './types.js';
