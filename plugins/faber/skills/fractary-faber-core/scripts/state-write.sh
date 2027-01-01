#!/usr/bin/env bash
#
# state-write.sh - Atomically write FABER workflow state
#
# Usage:
#   state-write.sh --run-id <run-id> < state.json
#   state-write.sh [<state-file>] < state.json  # Legacy mode
#   echo '{"status":"completed"}' | state-write.sh
#
# Features:
#   - File locking (flock) for concurrent access safety
#   - Atomic write (temp file + mv)
#   - Automatic backup before write
#   - Timestamp update
#   - Names the plugin's session as the record's writer, also on a run that the
#     CLI's runner created: what a session writes is self-reported
#   - JSON validation

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCK_TIMEOUT=30  # seconds to wait for lock

# Source shared library for centralized path computation
source "$SCRIPT_DIR/lib/load-faber-config.sh"

# Parse arguments
if [[ "${1:-}" == "--run-id" ]]; then
    RUN_ID="${2:?Run ID required with --run-id flag}"
    STATE_FILE="$(faber_get_state_path "$RUN_ID")"
else
    STATE_FILE="${1:-.fractary/faber/state.json}"
fi

LOCK_FILE="${STATE_FILE}.lock"

# Create state directory if needed
STATE_DIR=$(dirname "$STATE_FILE")
mkdir -p "$STATE_DIR"

# Read new state from stdin (before acquiring lock to minimize lock duration)
NEW_STATE=$(cat)

# Validate JSON (before acquiring lock)
if ! echo "$NEW_STATE" | jq empty 2>/dev/null; then
    echo "Error: Invalid JSON provided" >&2
    exit 1
fi

# Update timestamp and writer (before acquiring lock)
PLUGIN_VERSION=$(jq -r '.version' "$SCRIPT_DIR/../../../.claude-plugin/plugin.json" 2>/dev/null) || PLUGIN_VERSION="unknown"
NEW_STATE=$(echo "$NEW_STATE" | jq --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg version "$PLUGIN_VERSION" \
    '.updated_at = $ts | .writer = {name: "session", version: $version}')

# Temp file for atomic write
TEMP_FILE="${STATE_FILE}.tmp.$$"

# Cleanup function
cleanup() {
    rm -f "$TEMP_FILE" 2>/dev/null || true
}
trap cleanup EXIT

# Acquire exclusive lock and perform write
# Using flock with file descriptor 200
exec 200>"$LOCK_FILE"
if ! flock -w "$LOCK_TIMEOUT" 200; then
    echo "Error: Could not acquire lock on $STATE_FILE after ${LOCK_TIMEOUT}s" >&2
    exit 1
fi

# Critical section (under lock)
{
    # Backup existing state if it exists
    if [ -f "$STATE_FILE" ]; then
        "$SCRIPT_DIR/state-backup.sh" "$STATE_FILE" 2>/dev/null || true
    fi

    # Atomic write: temp file + mv
    echo "$NEW_STATE" > "$TEMP_FILE"
    mv "$TEMP_FILE" "$STATE_FILE"
}
# Lock automatically released when fd 200 closes (script exit)

exit 0
