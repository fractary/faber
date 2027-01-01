/**
 * Local Files Backend for FABER Event Gateway
 *
 * Stores what a session reports as notes: one JSON file each, in the run's local
 * detail, which git never carries. Reads the events that older sessions, and the
 * plugin's scripts, left in the run's events directory.
 * Uses atomic file operations for concurrent access safety.
 */
import { ConsolidateResult, EmitEventResult, FaberEvent, GetRunResult, ListRunsResult } from "../types.js";
export declare class LocalFilesBackend {
    private readonly basePath;
    private readonly resolvedBasePath;
    constructor(basePath: string);
    /**
     * Validate run_id format - accepts multiple formats
     * Format 1 (UUID): {org}/{project}/{uuid} - used by faber-manager/init-run-directory.sh
     * Format 2 (plan-based): {plan-slug}/{run-suffix} - used by workflow-run.md
     * Format 3 (flat plan): {plan-slug} - for direct plan-level operations
     */
    private validateRunId;
    /**
     * Get the directory path for a run with path traversal protection
     */
    private getRunDir;
    /**
     * Get the events directory for a run. It is only read
     */
    private getEventsDir;
    /**
     * Generate ISO timestamp with milliseconds for consistency
     */
    private getTimestamp;
    /**
     * Sleep helper for retry backoff
     */
    private sleep;
    /**
     * Get the number of the next note atomically using atomic rename pattern
     *
     * This approach is more reliable than file locking:
     * 1. Read current ID
     * 2. Write new ID to temp file with random suffix
     * 3. Atomically rename temp file to target
     * 4. If rename fails due to race, retry with exponential backoff
     *
     * A number that a note in the folder has is not given again.
     */
    private getNextNoteId;
    /**
     * Make the folder of a run's notes, in its local detail, and confirm that git
     * ignores what is written there. Like the runner's detail (run-detail.ts of the
     * SDK), a note can hold anything, and a commit step may stage everything.
     * @returns The real path of the folder
     * @throws Error if git does not confirm it. What was made for the note is then gone
     */
    private openNotesDir;
    /**
     * Keep what a session reports as a note of the run. It is in the session's words,
     * so it is no fact, decides no status, and is not written where git could carry it
     */
    emitEvent(eventData: Partial<FaberEvent>): Promise<EmitEventResult>;
    /**
     * Get run state and metadata
     */
    getRun(runId: string, includeEvents?: boolean): Promise<GetRunResult>;
    /**
     * Get events for a run with streaming support for large event sets
     * Uses a generator pattern to avoid loading all events into memory
     */
    getEventsStream(runId: string): AsyncGenerator<FaberEvent>;
    /**
     * Get all events for a run (for backward compatibility)
     * For large event sets, prefer getEventsStream
     */
    getEvents(runId: string): Promise<FaberEvent[]>;
    /**
     * List runs with optional filters
     * Uses an index file for performance when available
     */
    listRuns(filters: {
        work_id?: string;
        status?: string;
        org?: string;
        project?: string;
        limit?: number;
    }): Promise<ListRunsResult>;
    /**
     * Whether a log has a line that the runner's code wrote (`source: "runner"`)
     */
    private holdsRunnerLines;
    /**
     * Consolidate events to JSONL format using streaming
     * Avoids loading all events into memory
     */
    consolidateEvents(runId: string): Promise<ConsolidateResult>;
    /**
     * Update the runs index for faster listing
     * Should be called after run completion
     */
    updateRunsIndex(): Promise<void>;
}
//# sourceMappingURL=local-files.d.ts.map