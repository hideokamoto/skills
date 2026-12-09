#!/usr/bin/env bash
# Runs scripts/stop-gate.sh against throwaway git repositories and checks its exit code and output.
set -euo pipefail

plugin_root=$(cd "$(dirname "$0")/.." && pwd)
gate="$plugin_root/scripts/stop-gate.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

check() {
	local name=$1 expected=$2 actual=$3
	if [ "$expected" = "$actual" ]; then
		echo "ok   $name"
	else
		echo "FAIL $name: expected $expected, got $actual"
		failures=$((failures + 1))
	fi
}

# A repository with an origin whose main holds a passing test, cloned so origin/main exists.
new_repo() {
	local dir=$1
	git init -q --bare "$dir.git"
	git clone -q "$dir.git" "$dir" 2>/dev/null
	(
		cd "$dir"
		git checkout -q -b main
		mkdir -p .claude
		echo '{"gate": "sh test.sh"}' >.claude/guardrails.json
		echo 'exit 0' >test.sh
		git add -A
		git -c user.email=t@t -c user.name=t commit -q -m init
		git -c push.negotiate=false push -q origin main
		git remote set-head origin main
	)
}

run_gate() {
	local dir=$1 input=$2
	set +e
	stdout=$(cd "$dir" && printf '%s' "$input" | CLAUDE_PROJECT_DIR="$dir" CLAUDE_PLUGIN_ROOT="$plugin_root" "$gate" 2>"$work/stderr")
	status=$?
	set -e
}

# 1. No .claude/guardrails.json: does nothing.
mkdir -p "$work/plain"
run_gate "$work/plain" '{}'
check "no guardrails.json exits 0" 0 "$status"
check "no guardrails.json prints nothing" "" "$stdout$(cat "$work/stderr")"

repo="$work/repo"
new_repo "$repo"

# 2. Tree equal to origin/main: does not run the gate, so no state is written.
run_gate "$repo" '{"stop_hook_active":false}'
check "unchanged tree exits 0" 0 "$status"
check "unchanged tree writes no state" no "$([ -e "$repo/.git/agent-guardrails-gate" ] && echo yes || echo no)"

# 3. A change that passes: exit 0.
echo '// change' >"$repo/new.js"
run_gate "$repo" '{"stop_hook_active":false}'
check "passing change exits 0" 0 "$status"

# 4. A change that fails: exit 2 with a line on stdout. The failure output mentions
#    "No such file", which must not turn the block into a non-blocking error.
echo 'echo "cat: fixture.json: No such file or directory" >&2; exit 1' >"$repo/test.sh"
run_gate "$repo" '{"stop_hook_active":false}'
check "failing change exits 2" 2 "$status"
check "failing change writes stdout" yes "$([ -n "$stdout" ] && echo yes || echo no)"
check "failure output reaches stderr" yes "$(grep -q 'No such file' "$work/stderr" && echo yes || echo no)"

# 5. The same failing tree again, with stop_hook_active true: lets the turn end.
run_gate "$repo" '{ "stop_hook_active" : true }'
check "second stop on the same red tree exits 0" 0 "$status"

# 6. The same failing tree without stop_hook_active: blocks again.
run_gate "$repo" '{"stop_hook_active":false}'
check "new stop on the same red tree exits 2" 2 "$status"

# 7. Fixed: exit 0.
echo 'exit 0' >"$repo/test.sh"
run_gate "$repo" '{"stop_hook_active":true}'
check "fixed tree exits 0" 0 "$status"

# 8. A change to .claude/settings.json runs the settings check, and an error blocks.
echo '{"permissions":{"deny":["Bash(*deploy*)"]}}' >"$repo/.claude/settings.json"
run_gate "$repo" '{"stop_hook_active":false}'
check "bad settings exits 2" 2 "$status"
check "bad settings names the rule" yes "$(grep -q 'starts with' "$work/stderr" && echo yes || echo no)"
echo '{"permissions":{"deny":["Bash(deploy*)"]}}' >"$repo/.claude/settings.json"
run_gate "$repo" '{"stop_hook_active":false}'
check "fixed settings exits 0" 0 "$status"

# 9. guardrails.json without a gate: a non-blocking error, not a block.
echo '{}' >"$repo/.claude/guardrails.json"
run_gate "$repo" '{"stop_hook_active":false}'
check "guardrails.json without gate exits 1" 1 "$status"

if [ "$failures" -gt 0 ]; then
	echo "$failures check(s) failed"
	exit 1
fi
echo "all checks passed"
