/**
 * Local Files Backend for FABER Event Gateway
 *
 * Stores events as individual JSON files in the run's events directory. What a
 * session says about a run that the runner records is a note in the run's local detail
 * instead (run-notes.ts).
 * Uses atomic file operations for concurrent access safety.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { EventTypes, } from "../types.js";
import { readPlain, writeNote } from "./run-notes.js";
/**
 * Maximum retry attempts for atomic operations
 */
const MAX_RETRIES = 10;
const RETRY_DELAY_MS = 50;
/** Source of the events that the runner's code writes (sdk/js/src/state/run-events.ts) */
const RUNNER_SOURCE = "runner";
/** Name of the writer in the state file of a run that an agent session records, or took over from the runner */
const SESSION_WRITER = "session";
/**
 * Error result factories for type-safe error handling
 */
function createEmitEventError(runId, type, error) {
    return {
        status: "error",
        operation: "emit-event",
        event_id: 0,
        type: type === "unknown" ? "workflow_error" : type,
        run_id: runId,
        timestamp: new Date().toISOString(),
        event_path: "",
        error,
    };
}
function createGetRunError(runId, error) {
    return {
        status: "error",
        operation: "get-run",
        run_id: runId,
        metadata: null,
        state: null,
        error,
    };
}
function createConsolidateError(runId, error) {
    return {
        status: "error",
        operation: "consolidate-events",
        run_id: runId,
        events_consolidated: 0,
        output_path: "",
        size_bytes: 0,
        error,
    };
}
export class LocalFilesBackend {
    basePath;
    resolvedBasePath;
    constructor(basePath) {
        this.basePath = basePath;
        // Resolve the base path once for path traversal protection
        this.resolvedBasePath = path.resolve(basePath);
    }
    /**
     * Validate run_id format - accepts multiple formats
     * Format 1 (UUID): {org}/{project}/{uuid} - used by faber-manager/init-run-directory.sh
     * Format 2 (plan-based): {plan-slug}/{run-suffix} - used by workflow-run.md
     * Format 3 (flat plan): {plan-slug} - for direct plan-level operations
     */
    validateRunId(runId) {
        // Format 1: UUID-based - org/project/uuid (multi-char segments)
        if (/^[a-z0-9][a-z0-9_-]*[a-z0-9]\/[a-z0-9][a-z0-9_-]*[a-z0-9]\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId)) {
            return true;
        }
        // Format 1b: UUID-based - single-char org/project
        if (/^[a-z0-9]\/[a-z0-9]\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId)) {
            return true;
        }
        // Format 2: Plan-based - {plan-slug}/{run-suffix} (e.g., "fractary-faber-258/2026-02-11T18-56-42Z")
        if (/^[a-z0-9][a-z0-9-]*[a-z0-9]\/[a-zA-Z0-9][a-zA-Z0-9T_.-]*[a-zA-Z0-9]$/.test(runId)) {
            return true;
        }
        // Format 3: Flat plan-based slug (e.g., "fractary-faber-258")
        if (/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(runId)) {
            return true;
        }
        return false;
    }
    /**
     * Get the directory path for a run with path traversal protection
     */
    getRunDir(runId) {
        const runDir = path.join(this.basePath, runId);
        const resolvedRunDir = path.resolve(runDir);
        // Path traversal protection: ensure resolved path is within base path
        if (!resolvedRunDir.startsWith(this.resolvedBasePath + path.sep)) {
            throw new Error(`Path traversal attempt detected: ${runId}`);
        }
        return runDir;
    }
    /**
     * Get the events directory for a run
     */
    getEventsDir(runId) {
        return path.join(this.getRunDir(runId), "events");
    }
    /**
     * Generate ISO timestamp with milliseconds for consistency
     */
    getTimestamp() {
        return new Date().toISOString();
    }
    /**
     * Sleep helper for retry backoff
     */
    sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    /**
     * Get next event ID atomically using atomic rename pattern
     *
     * This approach is more reliable than file locking:
     * 1. Read current ID
     * 2. Write new ID to temp file with random suffix
     * 3. Atomically rename temp file to target
     * 4. If rename fails due to race, retry with exponential backoff
     */
    async getNextEventId(runId) {
        const eventsDir = this.getEventsDir(runId);
        const nextIdFile = path.join(eventsDir, ".next-id");
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            try {
                // Read current ID
                let currentId = 1;
                if (fs.existsSync(nextIdFile)) {
                    const content = fs.readFileSync(nextIdFile, "utf-8").trim();
                    currentId = parseInt(content, 10) || 1;
                }
                const nextId = currentId + 1;
                // Write to temp file with unique suffix
                const tempFile = `${nextIdFile}.${crypto.randomBytes(8).toString("hex")}`;
                fs.writeFileSync(tempFile, String(nextId), { flag: "wx" });
                try {
                    // Atomic rename - this is the critical section
                    fs.renameSync(tempFile, nextIdFile);
                    return currentId;
                }
                catch (renameErr) {
                    // Cleanup temp file if rename failed
                    try {
                        fs.unlinkSync(tempFile);
                    }
                    catch {
                        // Ignore cleanup errors
                    }
                    // If rename failed, another process won - retry
                    if (attempt < MAX_RETRIES - 1) {
                        await this.sleep(RETRY_DELAY_MS * (attempt + 1));
                        continue;
                    }
                    throw renameErr;
                }
            }
            catch (err) {
                if (err.code === "EEXIST" &&
                    attempt < MAX_RETRIES - 1) {
                    // Temp file already exists, retry
                    await this.sleep(RETRY_DELAY_MS * (attempt + 1));
                    continue;
                }
                throw err;
            }
        }
        throw new Error(`Failed to acquire event ID after ${MAX_RETRIES} attempts`);
    }
    /**
     * Update state.json atomically - CRITICAL operation
     * Throws on failure to ensure state consistency
     */
    updateState(runDir, eventId, timestamp) {
        const stateFile = path.join(runDir, "state.json");
        if (!fs.existsSync(stateFile)) {
            // Plan-based layouts store state at the parent level, not inside the run subdirectory.
            // Skip state update rather than failing -- the event file was already written successfully.
            return;
        }
        const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
        state.last_event_id = eventId;
        state.updated_at = timestamp;
        // Write to temp file first
        const tempFile = `${stateFile}.${crypto.randomBytes(8).toString("hex")}`;
        fs.writeFileSync(tempFile, JSON.stringify(state, null, 2));
        // Atomic rename
        try {
            fs.renameSync(tempFile, stateFile);
        }
        catch (err) {
            // Cleanup temp file
            try {
                fs.unlinkSync(tempFile);
            }
            catch {
                // Ignore cleanup errors
            }
            throw new Error(`Failed to update state file: ${err.message}`);
        }
    }
    /**
     * Keep what a session says about a run as a note. The runner records such a run
     * itself, so a note decides no status and changes no state file
     */
    async emitNote(runDir, runId, type, buildEvent) {
        const timestamp = this.getTimestamp();
        try {
            const { id, file } = await writeNote(runDir, type, (eventId) => JSON.stringify(buildEvent(eventId, timestamp), null, 2));
            return {
                status: "success",
                operation: "emit-event",
                event_id: id,
                type,
                run_id: runId,
                timestamp,
                event_path: path.join(runDir, file),
            };
        }
        catch (err) {
            return createEmitEventError(runId, type, `Note not written: ${err.message}`);
        }
    }
    /**
     * Emit a workflow event: a note when the runner records the run, else a file in the
     * run's events directory
     */
    async emitEvent(eventData) {
        const { run_id } = eventData;
        // Validate run_id
        if (!run_id || !this.validateRunId(run_id)) {
            return createEmitEventError(run_id || "", eventData.type || "unknown", "Invalid or missing run_id");
        }
        // Validate event type
        if (!eventData.type || !EventTypes.includes(eventData.type)) {
            return createEmitEventError(run_id, "unknown", `Invalid event type: ${eventData.type}`);
        }
        // Readers count a line of this source as a fact, so no caller may claim it
        const source = eventData.source;
        if (source !== undefined && typeof source !== "string") {
            return createEmitEventError(run_id, eventData.type, "Invalid source: it must be a string");
        }
        if (source?.trim().toLowerCase() === RUNNER_SOURCE) {
            return createEmitEventError(run_id, eventData.type, `Invalid source: "${RUNNER_SOURCE}" is only for events that the runner's code writes`);
        }
        // Get run directory with path traversal protection
        let runDir;
        try {
            runDir = this.getRunDir(run_id);
        }
        catch (err) {
            return createEmitEventError(run_id, eventData.type, err.message);
        }
        // Check run directory exists
        if (!fs.existsSync(runDir)) {
            return createEmitEventError(run_id, eventData.type, `Run directory not found: ${runDir}`);
        }
        // Build complete event
        const { type } = eventData;
        const buildEvent = (eventId, timestamp) => ({
            event_id: eventId,
            type,
            timestamp,
            run_id,
            ...(eventData.phase && { phase: eventData.phase }),
            ...(eventData.step && { step: eventData.step }),
            ...(eventData.status && { status: eventData.status }),
            user: eventData.user || process.env.USER || "unknown",
            source: eventData.source || "mcp-gateway",
            ...(eventData.message && { message: eventData.message }),
            ...(eventData.duration_ms && { duration_ms: eventData.duration_ms }),
            ...(eventData.metadata && { metadata: eventData.metadata }),
            ...(eventData.artifacts && { artifacts: eventData.artifacts }),
            ...(eventData.error && { error: eventData.error }),
        });
        // The plugin's scripts read events/ of a run that a session records, or took over
        if (this.isRecordedByRunner(runDir)) {
            return this.emitNote(runDir, run_id, type, buildEvent);
        }
        // Get next event ID atomically
        let eventId;
        try {
            eventId = await this.getNextEventId(run_id);
        }
        catch (err) {
            return createEmitEventError(run_id, eventData.type, `Failed to get event ID: ${err.message}`);
        }
        const timestamp = this.getTimestamp();
        const event = buildEvent(eventId, timestamp);
        // Write event file
        const eventsDir = this.getEventsDir(run_id);
        const eventFilename = `${String(eventId).padStart(3, "0")}-${eventData.type}.json`;
        const eventPath = path.join(eventsDir, eventFilename);
        fs.writeFileSync(eventPath, JSON.stringify(event, null, 2));
        // Update state.json - CRITICAL: throws on failure
        try {
            this.updateState(runDir, eventId, timestamp);
        }
        catch (err) {
            return createEmitEventError(run_id, eventData.type, `Event written but state update failed: ${err.message}`);
        }
        return {
            status: "success",
            operation: "emit-event",
            event_id: eventId,
            type: eventData.type,
            run_id,
            timestamp,
            event_path: eventPath,
        };
    }
    /**
     * Get run state and metadata
     */
    async getRun(runId, includeEvents = false) {
        if (!this.validateRunId(runId)) {
            return createGetRunError(runId, "Invalid run_id format");
        }
        let runDir;
        try {
            runDir = this.getRunDir(runId);
        }
        catch (err) {
            return createGetRunError(runId, err.message);
        }
        if (!fs.existsSync(runDir)) {
            return createGetRunError(runId, "Run not found");
        }
        const metadataFile = path.join(runDir, "metadata.json");
        const stateFile = path.join(runDir, "state.json");
        try {
            const metadata = JSON.parse(fs.readFileSync(metadataFile, "utf-8"));
            const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
            const result = {
                status: "success",
                operation: "get-run",
                run_id: runId,
                metadata,
                state,
            };
            if (includeEvents) {
                const eventsDir = this.getEventsDir(runId);
                if (fs.existsSync(eventsDir)) {
                    const eventFiles = fs
                        .readdirSync(eventsDir)
                        .filter((f) => f.endsWith(".json"));
                    result.event_count = eventFiles.length;
                }
                else {
                    result.event_count = 0;
                }
            }
            return result;
        }
        catch (err) {
            return createGetRunError(runId, `Failed to read run data: ${err.message}`);
        }
    }
    /**
     * Get events for a run with streaming support for large event sets
     * Uses a generator pattern to avoid loading all events into memory
     */
    async *getEventsStream(runId) {
        if (!this.validateRunId(runId)) {
            return;
        }
        let eventsDir;
        try {
            eventsDir = this.getEventsDir(runId);
        }
        catch {
            return;
        }
        if (!fs.existsSync(eventsDir)) {
            return;
        }
        const eventFiles = fs
            .readdirSync(eventsDir)
            .filter((f) => f.endsWith(".json"))
            .sort();
        for (const file of eventFiles) {
            try {
                const content = fs.readFileSync(path.join(eventsDir, file), "utf-8");
                yield JSON.parse(content);
            }
            catch {
                // Skip invalid event files
                continue;
            }
        }
    }
    /**
     * Get all events for a run (for backward compatibility)
     * For large event sets, prefer getEventsStream
     */
    async getEvents(runId) {
        const events = [];
        for await (const event of this.getEventsStream(runId)) {
            events.push(event);
        }
        return events;
    }
    /**
     * List runs with optional filters
     * Uses an index file for performance when available
     */
    async listRuns(filters) {
        const { work_id, status, org, project, limit = 20 } = filters;
        const runs = [];
        // Check if base path exists
        if (!fs.existsSync(this.basePath)) {
            return {
                status: "success",
                operation: "list-runs",
                runs: [],
                total: 0,
            };
        }
        // Check for index file (optimization for large run counts)
        const indexFile = path.join(this.basePath, ".runs-index.json");
        if (fs.existsSync(indexFile)) {
            try {
                const index = JSON.parse(fs.readFileSync(indexFile, "utf-8"));
                let filtered = index;
                if (org) {
                    filtered = filtered.filter((r) => r.run_id.startsWith(`${org}/`));
                }
                if (project && org) {
                    filtered = filtered.filter((r) => r.run_id.startsWith(`${org}/${project}/`));
                }
                if (work_id) {
                    filtered = filtered.filter((r) => r.work_id === work_id);
                }
                if (status) {
                    filtered = filtered.filter((r) => r.status === status);
                }
                return {
                    status: "success",
                    operation: "list-runs",
                    runs: filtered.slice(0, limit),
                    total: filtered.length,
                };
            }
            catch {
                // Fall through to directory traversal if index is invalid
            }
        }
        // Directory traversal fallback
        try {
            const orgs = fs.readdirSync(this.basePath);
            for (const orgName of orgs) {
                // Skip hidden files and index
                if (orgName.startsWith("."))
                    continue;
                if (org && orgName !== org)
                    continue;
                const orgDir = path.join(this.basePath, orgName);
                if (!fs.statSync(orgDir).isDirectory())
                    continue;
                const projects = fs.readdirSync(orgDir);
                for (const projectName of projects) {
                    if (projectName.startsWith("."))
                        continue;
                    if (project && projectName !== project)
                        continue;
                    const projectDir = path.join(orgDir, projectName);
                    if (!fs.statSync(projectDir).isDirectory())
                        continue;
                    const uuids = fs.readdirSync(projectDir);
                    for (const uuid of uuids) {
                        if (uuid.startsWith("."))
                            continue;
                        const runDir = path.join(projectDir, uuid);
                        if (!fs.statSync(runDir).isDirectory())
                            continue;
                        const stateFile = path.join(runDir, "state.json");
                        if (!fs.existsSync(stateFile))
                            continue;
                        try {
                            const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
                            // Apply filters
                            if (work_id && state.work_id !== work_id)
                                continue;
                            if (status && state.status !== status)
                                continue;
                            runs.push({
                                run_id: `${orgName}/${projectName}/${uuid}`,
                                work_id: state.work_id,
                                status: state.status,
                                created_at: state.started_at || state.updated_at,
                                updated_at: state.updated_at,
                                completed_at: state.completed_at,
                                current_phase: state.current_phase,
                            });
                        }
                        catch {
                            // Skip invalid state files
                            continue;
                        }
                    }
                }
            }
        }
        catch (err) {
            return {
                status: "error",
                operation: "list-runs",
                runs: [],
                total: 0,
                error: `Failed to list runs: ${err.message}`,
            };
        }
        // Sort by created_at descending
        runs.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        return {
            status: "success",
            operation: "list-runs",
            runs: runs.slice(0, limit),
            total: runs.length,
        };
    }
    /**
     * Whether a log has a line that the runner's code wrote (`source: "runner"`)
     */
    holdsRunnerLines(file) {
        if (!fs.existsSync(file))
            return false;
        return fs
            .readFileSync(file, "utf-8")
            .split("\n")
            .some((line) => {
            try {
                return JSON.parse(line)?.source === RUNNER_SOURCE;
            }
            catch {
                return false;
            }
        });
    }
    /**
     * Whether the runner records a run: its event log holds the runner's lines, and no
     * session took the run over. A log that is not a plain file, or cannot be read, is not
     * known to be the runner's
     */
    isRecordedByRunner(runDir) {
        const log = path.join(runDir, "events.jsonl");
        try {
            // To read a named pipe would wait for ever
            return fs.statSync(log).isFile() && this.holdsRunnerLines(log) && !this.isTakenOver(runDir);
        }
        catch {
            return false;
        }
    }
    /**
     * Whether the state file of a plan-scoped run, {plan-id}/state-{run-suffix}.json, names
     * a session as its writer. One that cannot be read as a plain JSON file does not
     */
    isTakenOver(runDir) {
        try {
            const planDir = fs.realpathSync(path.dirname(runDir));
            const state = readPlain(path.join(planDir, `state-${path.basename(runDir)}.json`));
            return state !== undefined && JSON.parse(state)?.writer?.name === SESSION_WRITER;
        }
        catch {
            return false;
        }
    }
    /**
     * Consolidate events to JSONL format using streaming
     * Avoids loading all events into memory
     */
    async consolidateEvents(runId) {
        if (!this.validateRunId(runId)) {
            return createConsolidateError(runId, "Invalid run_id format");
        }
        let runDir;
        try {
            runDir = this.getRunDir(runId);
        }
        catch (err) {
            return createConsolidateError(runId, err.message);
        }
        if (!fs.existsSync(runDir)) {
            return createConsolidateError(runId, "Run not found");
        }
        const outputPath = path.join(runDir, "events.jsonl");
        // A plan-scoped run keeps the runner's own log at this path
        if (this.holdsRunnerLines(outputPath)) {
            return createConsolidateError(runId, "events.jsonl holds lines the runner wrote, and is not replaced. The files in events/ are unchanged");
        }
        const tempPath = `${outputPath}.${crypto.randomBytes(8).toString("hex")}`;
        let eventCount = 0;
        try {
            // Use write stream for memory efficiency
            const writeStream = fs.createWriteStream(tempPath);
            for await (const event of this.getEventsStream(runId)) {
                writeStream.write(JSON.stringify(event) + "\n");
                eventCount++;
            }
            // Close the stream and wait for completion
            await new Promise((resolve, reject) => {
                writeStream.on("finish", resolve);
                writeStream.on("error", reject);
                writeStream.end();
            });
            // Atomic rename
            fs.renameSync(tempPath, outputPath);
            const stats = fs.statSync(outputPath);
            return {
                status: "success",
                operation: "consolidate-events",
                run_id: runId,
                events_consolidated: eventCount,
                output_path: outputPath,
                size_bytes: stats.size,
            };
        }
        catch (err) {
            // Cleanup temp file on error
            try {
                fs.unlinkSync(tempPath);
            }
            catch {
                // Ignore cleanup errors
            }
            return createConsolidateError(runId, `Failed to consolidate events: ${err.message}`);
        }
    }
    /**
     * Update the runs index for faster listing
     * Should be called after run completion
     */
    async updateRunsIndex() {
        const result = await this.listRuns({ limit: 10000 });
        if (result.status === "success") {
            const indexFile = path.join(this.basePath, ".runs-index.json");
            fs.writeFileSync(indexFile, JSON.stringify(result.runs, null, 2));
        }
    }
}
//# sourceMappingURL=local-files.js.map