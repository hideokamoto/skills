#!/usr/bin/env bash
# Stop hook: keeps Claude from ending its turn while the repository's gate command fails.
#
# A repository opts in by committing .claude/guardrails.json with a "gate" command:
#   {"gate": "pnpm run validate"}
# Without that file this hook exits 0 and does nothing, so enabling the plugin for
# every repository is safe.
set -euo pipefail

input=$(cat)

# The input's cwd follows Claude into a worktree and after a cd; CLAUDE_PROJECT_DIR stays
# where the session started, which in a cloud session with several repositories is the
# directory above the clones.
cwd=
if command -v node >/dev/null 2>&1; then
	cwd=$(printf '%s' "$input" | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  try {
    const c = JSON.parse(s).cwd;
    if (typeof c === "string") process.stdout.write(c);
  } catch {}
});
') || cwd=
fi
start=${cwd:-${CLAUDE_PROJECT_DIR:-$PWD}}
[ -d "$start" ] || start=${CLAUDE_PROJECT_DIR:-$PWD}
root=$(git -C "$start" rev-parse --show-toplevel 2>/dev/null || echo "$start")
config="$root/.claude/guardrails.json"
[ -f "$config" ] || exit 0
cd "$root"

plugin_root=${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}

if ! command -v node >/dev/null 2>&1; then
	echo "agent-guardrails: node is not on PATH, so .claude/guardrails.json cannot be read. The gate did not run." >&2
	exit 1
fi
gate=$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (c.gate === undefined && c.mcpHooks === true) process.exit(0);
if (typeof c.gate !== "string" || c.gate.trim() === "") process.exit(3);
process.stdout.write(c.gate);
' "$config") || {
	echo "agent-guardrails: $config has no non-empty \"gate\" string. The gate did not run." >&2
	exit 1
}
# The repository opted in to the MCP hooks only (scripts/run-mcp-hooks.mjs).
[ -n "$gate" ] || exit 0

if ! git rev-parse --git-dir >/dev/null 2>&1; then
	echo "agent-guardrails: $root is not a git repository. The gate did not run." >&2
	exit 1
fi

# stop_hook_active is true when Claude is already continuing because of a Stop hook.
compact=${input//[[:space:]]/}
case "$compact" in
*'"stop_hook_active":true'*) stop_hook_active=true ;;
*) stop_hook_active=false ;;
esac

state_file=$(git rev-parse --git-path agent-guardrails-gate)
log_file=$(git rev-parse --path-format=absolute --git-path agent-guardrails-gate.log)
scratch_index=$(mktemp)
output=$(mktemp)
trap 'rm -f "$scratch_index" "$output"' EXIT

# Tree of the whole working tree, untracked files included, built on a copy of the index.
# cp -p keeps the index's mtime. Git re-reads a file whose mtime is not older than the
# index; a copy with a new mtime would make an edit that keeps the size within the same
# second look unchanged.
working_tree() {
	cp -p "$(git rev-parse --git-path index)" "$scratch_index"
	GIT_INDEX_FILE="$scratch_index" sh -c 'git add -A && git write-tree'
}
tree=$(working_tree)

base_ref=$(git symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main)
base_tree=$(git rev-parse --verify --quiet "$base_ref^{tree}" || true)
if [ -n "$base_tree" ] && [ "$tree" = "$base_tree" ]; then
	exit 0
fi

state=$(cat "$state_file" 2>/dev/null || true)
if [ "$state" = "green $tree" ]; then
	exit 0
fi
# A second stop on a tree that already failed goes through, so a failure caused by the
# environment (a service that cannot be reached, a missing tool) does not loop.
if [ "$state" = "red $tree" ] && [ "$stop_hook_active" = true ]; then
	exit 0
fi

# Settings are checked only when .claude/ differs from the default branch, so a problem
# that is already on the default branch does not block unrelated work.
settings_changed=yes
if [ -n "$base_tree" ] && git diff --quiet "$base_tree" "$tree" -- .claude; then
	settings_changed=
fi

if ! command -v nix >/dev/null 2>&1; then
	for profile in /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh "$HOME/.nix-profile/etc/profile.d/nix.sh"; do
		# shellcheck disable=SC1090
		[ -f "$profile" ] && . "$profile" && break
	done
fi
nix_flags=(--extra-experimental-features 'nix-command flakes')
use_nix=
if [ -f flake.nix ] && command -v nix >/dev/null 2>&1 &&
	nix "${nix_flags[@]}" develop -c true >/dev/null 2>&1; then
	use_nix=yes
fi

run_gate() {
	if [ -n "$settings_changed" ]; then
		echo "== agent-guardrails: checking .claude/settings.json"
		node "$plugin_root/scripts/check-settings.mjs" "$root" || return 1
	fi
	echo "== agent-guardrails: $gate"
	if [ -n "$use_nix" ]; then
		nix "${nix_flags[@]}" develop -c sh -c "$gate"
	else
		sh -c "$gate"
	fi
}

# A result is recorded only for the tree that was checked. If files changed while the gate
# ran, the next stop checks again.
record() {
	if [ "$(working_tree)" = "$tree" ]; then
		echo "$1 $tree" >"$state_file"
	fi
}

if run_gate >"$output" 2>&1; then
	record green
	exit 0
fi

record red
cp "$output" "$log_file"

# Claude Code treats exit 2 with empty stdout and "No such file" or "can't open" in stderr
# as a missing hook script and does not block. Test output can contain ENOENT text, so
# stdout always gets a line.
echo "agent-guardrails: gate failed: $gate"
{
	echo "The gate failed: $gate"
	echo "Fix the implementation. Do not delete, skip, or loosen a test to make it pass."
	echo "Full output: $log_file"
	echo "--- last 60 lines ---"
	tail -n 60 "$output"
} >&2
exit 2
