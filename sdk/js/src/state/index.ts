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
  RunWork,
  RunSaveErrorCode,
} from './run-state.js';
export type {
  RunEvent,
  RunEventType,
  RunEventMetadata,
  RunEventError,
  RunErrorCode,
  RunWarningCode,
  RunArchiveReason,
  RunSaveReason,
  RunPushReason,
  RunApprovalReason,
  RunRetryReason,
  RunStepDecidedBy,
} from './run-events.js';
export type { RunFactField, RunFacts, RunPlugin, RunStepFacts, RunStepLoaded } from './run-facts.js';
export { RUN_PHASES, WORKFLOW_ID_FORM, workflowIdForEvent } from './run-events.js';
export { RunDetail, readPlainFile } from './run-detail.js';
export { mayNameApprover } from './approver-name.js';
export type { RunDetailLog, RunDetailOptions } from './run-detail.js';
export type { RunDetailArchive, RunDetailArchiveOutcome, RunDetailStorage } from './run-detail-archive.js';
export { readDetailArchive } from './detail-archive-source.js';
export { RUN_REF_PREFIX, RUN_SAVE_REMOTE } from './run-ref.js';
export { RunFetchError, fetchRuns, listRemoteRuns } from './run-fetch.js';
export type { FetchedRun, ListedRun, RunFetchOptions, RunFetchProblem, RunFetchStatus, RunListStatus } from './run-fetch.js';
export { findPlanFault } from './plan-check.js';
export { isRunPlace, restoreRun } from './run-restore.js';
export type { RunRestoreOptions, RunRestoreOutcome, SavedPlan } from './run-restore.js';
export { RunNotStartedError, RunSaver, resumeCommand } from './run-save.js';
export type { RunNotStartedReason, RunSaverOptions } from './run-save.js';
export { RUN_SAVE_VARIABLE, readRunSave } from './run-save-setting.js';
export type { RunSaveSetting } from './run-save-setting.js';
export type { SessionContext, LoadSessionOptions, SaveSessionOptions } from './session.js';
export * from './types.js';
