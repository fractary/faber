#!/usr/bin/env bash
#
# The real test of milestone H1.7 (docs/specs/run-records-and-save-points.md, §11.2):
# does the code host accept, keep and return a git ref outside branches and tags?
#
# It pushes refs under refs/faber/runs/ to a THROWAWAY repository, lists them,
# fetches them into a fresh clone, tries a push that is not a fast-forward, and
# deletes the test refs afterwards. It is run by hand and is not part of CI.
#
# Usage: scripts/run-ref-host-test.sh <url of a throwaway repository>
#
# git must be able to push to the repository (for example through a credential
# helper). Nothing is printed that names the repository or its owner.

set -u

URL="${1:?Usage: $0 <url of a throwaway repository>}"
RUN_ID="acme-widgets-1-run-2030-01-01T00-00-00Z"
REF="refs/faber/runs/$RUN_ID"
SUFFIX="2030-01-01T00-00-00Z"

WORK_DIR="$(mktemp -d)"
FAILED=0

# The identity of a save, as §1.7 proposes it: it names no person and no host
g() { git -c user.name='FABER runner' -c user.email='runner@faber.invalid' -c advice.detachedHead=false "$@"; }

check() { # check <what> <command...>: the command must succeed
  local what="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "PASS  $what"; else echo "FAIL  $what"; FAILED=1; fi
}

refuse() { # refuse <what> <command...>: the command must fail
  local what="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "FAIL  $what"; FAILED=1; else echo "PASS  $what"; fi
}

note() { echo "NOTE  $*"; }

cleanup() {
  # The test refs are deleted, whatever happened
  git -C "$WORK_DIR/writer" push -q origin ":$REF" >/dev/null 2>&1
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Write a save as the runner does (sdk/js/src/state/run-save.ts): a commit whose
# tree holds the summary files under the paths they have in the plan's folder, with
# that folder as its root. It is made through git objects, so that the branch, the
# index and the working tree are not touched (§1.7, proposed details).
# save <repository> <event count> -> prints the commit
save() {
  local repo="$1" events="$2" blob_state blob_events blob_plan folder tree parents=() previous work
  blob_plan="$(printf '{"id":"acme-widgets-1"}\n' | git -C "$repo" hash-object -w --stdin)"
  blob_state="$(printf '{"run_id":"%s","status":"in_progress","events":%s}\n' "$RUN_ID" "$events" | git -C "$repo" hash-object -w --stdin)"
  blob_events="$(for i in $(seq 1 "$events"); do printf '{"event_id":%s,"source":"runner"}\n' "$i"; done | git -C "$repo" hash-object -w --stdin)"
  folder="$(printf '100644 blob %s\tevents.jsonl\000' "$blob_events" | git -C "$repo" mktree -z)"
  tree="$(printf '100644 blob %s\tplan.json\000100644 blob %s\tstate-%s.json\000040000 tree %s\t%s\000' \
    "$blob_plan" "$blob_state" "$SUFFIX" "$folder" "$SUFFIX" | git -C "$repo" mktree -z)"
  # Parents: the previous save, and the work's head commit
  previous="$(git -C "$repo" rev-parse -q --verify "$REF" 2>/dev/null)"
  work="$(git -C "$repo" rev-parse HEAD)"
  [ -n "$previous" ] && parents+=(-p "$previous")
  parents+=(-p "$work")
  g -C "$repo" commit-tree "$tree" "${parents[@]}" -m "run $RUN_ID, event $events"
}

echo "git $(git --version | cut -d' ' -f3), $(date -u +%F)"

# --- The writer: a clone with work that no branch on the code host holds
check "clone the throwaway repository" git clone -q "$URL" "$WORK_DIR/writer"
W="$WORK_DIR/writer"
g -C "$W" checkout -q -b work-never-pushed
echo "work" > "$W/work.txt"
g -C "$W" add work.txt
g -C "$W" commit -q -m "work that no pushed branch holds"
WORK_COMMIT="$(git -C "$W" rev-parse HEAD)"
STATUS_BEFORE="$(git -C "$W" status --porcelain; git -C "$W" rev-parse HEAD; git -C "$W" symbolic-ref HEAD)"

check "the run ID is a valid ref name" git check-ref-format "$REF"
SAVE1="$(save "$W" 3)"
git -C "$W" update-ref "$REF" "$SAVE1"
STATUS_AFTER="$(git -C "$W" status --porcelain; git -C "$W" rev-parse HEAD; git -C "$W" symbolic-ref HEAD)"
check "a save leaves status, head and branch as they were" test "$STATUS_BEFORE" = "$STATUS_AFTER"

# --- Accept
check "the code host accepts a push of $REF" git -C "$W" push -q origin "$REF:$REF"

# --- Keep and list
check "a listing names the ref" sh -c "git ls-remote '$URL' '$REF' | grep -q '$SAVE1'"
refuse "the ref is not listed as a branch" sh -c "git ls-remote --heads '$URL' | grep -q 'faber'"
refuse "the ref is not listed as a tag" sh -c "git ls-remote --tags '$URL' | grep -q 'faber'"

# --- Return: a fresh clone
check "a fresh clone succeeds" git clone -q "$URL" "$WORK_DIR/reader"
R="$WORK_DIR/reader"
refuse "a plain clone does not bring the ref" git -C "$R" rev-parse -q --verify "$REF"
# A clone from a folder on this machine copies every object; a clone over the network does not
if git -C "$R" cat-file -e "$WORK_COMMIT" 2>/dev/null; then note "a plain clone brought the work commit"; else note "a plain clone did not bring the work commit"; fi
check "a fetch that asks for run refs brings the ref" git -C "$R" fetch -q origin 'refs/faber/runs/*:refs/faber/runs/*'
check "the fetched ref is the save" test "$(git -C "$R" rev-parse "$REF" 2>/dev/null)" = "$SAVE1"
check "the same fetch brought the work commit that no branch holds" git -C "$R" cat-file -e "$WORK_COMMIT"
check "the state file is read from the ref, with no checkout" sh -c "git -C '$R' show '$REF:state-$SUFFIX.json' | grep -q '\"events\":3'"
check "a save holds the three summary files and nothing else" test "$(git -C "$R" ls-tree -r --name-only "$REF")" = "$SUFFIX/events.jsonl
plan.json
state-$SUFFIX.json"
check "the event log is read from the ref" sh -c "test \"\$(git -C '$R' show '$REF:$SUFFIX/events.jsonl' | wc -l)\" -eq 3"

# --- A second save on top is a fast-forward
SAVE2="$(save "$W" 5)"
git -C "$W" update-ref "$REF" "$SAVE2"
check "a second save, on top of the first, is accepted" git -C "$W" push -q origin "$REF:$REF"
check "a plain fetch moves the reader's ref forward" git -C "$R" fetch -q origin 'refs/faber/runs/*:refs/faber/runs/*'
check "the reader now has the second save" test "$(git -C "$R" rev-parse "$REF" 2>/dev/null)" = "$SAVE2"

# --- One runner at a time: a second runner that did not see the second save
git clone -q "$URL" "$WORK_DIR/second" >/dev/null 2>&1
S="$WORK_DIR/second"
git -C "$S" fetch -q origin "$SAVE1" >/dev/null 2>&1
git -C "$S" update-ref "$REF" "$SAVE1"
OTHER="$(save "$S" 4)"
git -C "$S" update-ref "$REF" "$OTHER"
refuse "a push that is not a fast-forward is refused" git -C "$S" push -q origin "$REF:$REF"
check "the ref on the code host is still the second save" sh -c "git ls-remote '$URL' '$REF' | grep -q '$SAVE2'"
refuse "a plain fetch does not replace a save that was not pushed" git -C "$S" fetch -q origin 'refs/faber/runs/*:refs/faber/runs/*'
check "the second runner's unpushed save is still there" test "$(git -C "$S" rev-parse "$REF" 2>/dev/null)" = "$OTHER"

# --- Delete
check "the test ref is deleted" git -C "$W" push -q origin ":$REF"
refuse "a listing no longer names it" sh -c "git ls-remote '$URL' '$REF' | grep -q ."

if [ "$FAILED" -eq 0 ]; then echo "All checks passed"; else echo "Some checks FAILED"; fi
exit "$FAILED"
