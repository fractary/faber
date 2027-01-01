#!/usr/bin/env bash
# Tests for the writer that plugin runs name in a state file: what an agent
# session writes must not read as written by the CLI's runner.

source "$(dirname "${BASH_SOURCE[0]}")/lib/test-helpers.sh"

STATE="$RUNS/$PLAN_ID/state-$RUN_SUFFIX.json"
VERSION=$(jq -r '.version' "$PLUGIN_ROOT/.claude-plugin/plugin.json")

test_a_written_state_names_the_session() {
    echo '{"status": "in_progress"}' | "$CORE_SCRIPTS/state-write.sh" "$STATE" > /dev/null
    assert_eq "{\"name\":\"session\",\"version\":\"$VERSION\"}" "$(jq -c .writer "$STATE")" "writer"
    assert_eq null "$(jq .record_version "$STATE")" "record_version"
}

test_taking_over_a_runners_state_replaces_only_the_writer() {
    echo '{"record_version": 1, "writer": {"name": "runner", "version": "2.0.0"}, "status": "failed"}' |
        "$CORE_SCRIPTS/state-write.sh" "$STATE" > /dev/null
    assert_eq "{\"name\":\"session\",\"version\":\"$VERSION\"}" "$(jq -c .writer "$STATE")" "writer"
    assert_eq 1 "$(jq .record_version "$STATE")" "record_version"
    assert_eq failed "$(jq -r .status "$STATE")" "status"
}

run_tests
