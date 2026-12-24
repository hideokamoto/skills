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

# run_gate DIR INPUT [PROJECT_DIR]: runs the hook from DIR. CLAUDE_PROJECT_DIR defaults to DIR.
run_gate() {
	local dir=$1 input=$2 project=${3:-$1}
	set +e
	stdout=$(cd "$dir" && printf '%s' "$input" | CLAUDE_PROJECT_DIR="$project" CLAUDE_PLUGIN_ROOT="$plugin_root" "$gate" 2>"$work/stderr")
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

# 9b. A repository that opts in to the MCP hooks only: the Stop gate stays out of the way.
echo '{"mcpHooks": true}' >"$repo/.claude/guardrails.json"
run_gate "$repo" '{"stop_hook_active":false}'
check "mcpHooks without gate exits 0" 0 "$status"
check "mcpHooks without gate prints nothing" "" "$stdout$(cat "$work/stderr")"

echo '{"gate": "sh test.sh"}' >"$repo/.claude/guardrails.json"

# 10. A cloud session with several repositories starts above the clones. The input's cwd
#     names the repository Claude is working in, so the gate runs there.
mkdir -p "$repo/src"
echo 'exit 1' >"$repo/test.sh"
run_gate "$work" "{\"stop_hook_active\":false,\"cwd\":\"$repo/src\"}" "$work"
check "cwd inside a repository below CLAUDE_PROJECT_DIR runs its gate" 2 "$status"
echo 'exit 0' >"$repo/test.sh"
run_gate "$work" "{\"stop_hook_active\":false,\"cwd\":\"$work\"}" "$work"
check "cwd without guardrails.json exits 0" 0 "$status"

# 11. A worktree: the gate checks the worktree, not the checkout CLAUDE_PROJECT_DIR names,
#     and keeps its state in the worktree's git directory.
git -C "$repo" add -A && git -C "$repo" -c user.email=t@t -c user.name=t commit -q -m wip
git -C "$repo" worktree add -q "$work/wt" -b wt 2>/dev/null
echo 'exit 1' >"$work/wt/test.sh"
run_gate "$repo" "{\"stop_hook_active\":false,\"cwd\":\"$work/wt\"}"
check "failing change in a worktree exits 2" 2 "$status"
wt_state=$(git -C "$work/wt" rev-parse --path-format=absolute --git-path agent-guardrails-gate)
check "worktree state is kept apart" "red" "$(cut -d' ' -f1 "$wt_state" 2>/dev/null)"
if [ "$(cut -d' ' -f1 "$wt_state" 2>/dev/null)" != red ]; then
	git --version
	find "$work" -name 'agent-guardrails-gate*' -path '*.git*' -exec sh -c 'echo "$1: $(head -c 60 "$1")"' _ {} \;
	echo "stdout: $stdout"
	tail -n 20 "$work/stderr"
fi

# 12. Files that change while the gate runs: the result is not recorded for the old tree.
echo 'date +%s%N >stamp.txt; exit 0' >"$repo/test.sh"
rm -f "$repo/.git/agent-guardrails-gate"
run_gate "$repo" '{"stop_hook_active":false}'
check "a tree that changed during the gate exits 0" 0 "$status"
check "a tree that changed during the gate records nothing" no \
	"$([ -e "$repo/.git/agent-guardrails-gate" ] && echo yes || echo no)"

if [ "$failures" -gt 0 ]; then
	echo "$failures check(s) failed"
	exit 1
fi
echo "all checks passed"
