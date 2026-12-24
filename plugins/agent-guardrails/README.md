# agent-guardrails

A Claude Code plugin with three checks for repositories where Claude works:

- **Stop gate**: a `Stop` hook that keeps Claude from ending its turn while the repository's gate command fails. The failure output goes back to Claude, which then fixes the code.
- **MCP hooks**: runs a repository's own `PreToolUse` and `PostToolUse` hooks for MCP tools in the cloud sessions that do not load `.claude/settings.json`: project threads, and sessions with several repositories.
- **Settings check**: `scripts/check-settings.mjs` reports mistakes in `.claude/settings.json` that Claude Code accepts without complaint: hooks that never fire and permission rules that match more than they appear to.

## Opt a repository in

The plugin's hooks run in every repository where the plugin is enabled, and do nothing until a repository commits `.claude/guardrails.json`. Both keys are optional:

```json
{ "gate": "pnpm run validate", "mcpHooks": true }
```

`gate` is a shell command run from the root of the repository Claude is working in: the hook takes the `cwd` from its input, which follows Claude into a worktree and after a `cd`, and falls back to `CLAUDE_PROJECT_DIR`. Pick checks that finish in seconds to a couple of minutes (lint, typecheck, unit tests); leave slow builds to CI. If the repository has a `flake.nix` and `nix develop` works, the command runs inside the dev shell.

## What the Stop gate does

1. It builds a git tree of the whole working tree, untracked files included, without touching the index.
2. If that tree equals the default branch on `origin`, or already passed, it exits 0 without running anything.
3. If anything under `.claude/` differs from the default branch, it runs the settings check first.
4. It runs the gate command. On failure it exits 2, which blocks the stop and sends the last 60 lines to Claude; the message names the file with the full output, `agent-guardrails-gate.log` in the git directory (`git rev-parse --git-path agent-guardrails-gate.log`, which differs per worktree).
5. When Claude stops again on the same failing tree, the gate lets it through. A failure caused by the environment, such as a service that cannot be reached, then ends the turn instead of looping.

It always prints a line to stdout before exiting 2. Claude Code treats exit 2 with empty stdout and "No such file" in stderr as a missing hook script and does not block, and test output can contain that text.

## What the MCP hooks do

Claude Code [does not run a repository's hooks](https://code.claude.com/docs/en/claude-projects.md) in a project's cloud threads, nor in a cloud session with several repositories. A hook that checks an article before an MCP tool saves it is skipped there without a message. Hooks of a plugin that is enabled for the claude.ai account do run.

With `"mcpHooks": true`, the plugin reads the `command` hooks for the called MCP tool from the repository's `.claude/settings.json` and runs them with the same input, with `CLAUDE_PROJECT_DIR` set to that repository. It looks in the session's directory, the directories directly below it, and the repository around the current directory.

- **Several answers**: a deny wins over an ask. Reasons and added context are joined.
- **Not passed on**: `allow` and `updatedInput`. Claude Code leaves a repository's permission settings out of these sessions, so a clone cannot approve or change a call here either.
- **Cloud sessions only**: nothing runs on your own computer. Claude Code loads the hooks there itself, after you trust the folder.
- **Trust**: in a cloud session, a repository that Claude clones into a searched directory runs its hooks if it has opted in. Do not clone a repository you do not trust into a session that has this plugin.
- **Failures**: a hook that crashes, runs longer than 50 seconds or prints JSON with a wrong field is reported and does not block, as in Claude Code itself. `"onFailure": "block"` on the hook makes it block.
- **Not supported**: hooks with `if`, `async` or `asyncRewake`, which are reported and do not run, and the decision `defer`, which counts as a failure.
- **No second run**: set a value of your own in the same `settings.json`. Claude Code applies `env` and `hooks` together, so the plugin skips the repository when it finds that value in its environment.

```json
{ "env": { "AGENT_GUARDRAILS_SETTINGS": "my-repository" }, "hooks": { } }
```

## What the settings check reports

Errors (the gate blocks on these):

- A `Bash(...)` permission rule that starts with `*`. It matches the text anywhere in a command, so a deny rule also blocks a harmless `grep` or a commit message that mentions it.
- A tool-event hook matcher that can never match a tool name: a lowercase name such as `bash`, a permission rule such as `Bash(git commit*)`, or a regular expression that does not compile. A regex such as `Bash(.*)` that does match the tool name passes.
- A hook command under `$CLAUDE_PROJECT_DIR` whose script does not exist or is not executable.

Warnings:

- A `Read(./x)`, `Edit(./x)` or `Write(./x)` rule without the `/x` form. `./` is relative to the current directory and stops matching after a `cd`.
- A matcher on `TaskCreate`, `TaskUpdate`, `TaskGet`, `TaskList` or `TodoWrite` without `env.CLAUDE_CODE_ENABLE_TODO_TOOLS: "1"`. Those tools exist by default only on Opus 4.7, Sonnet 4.6, Haiku 4.5 and earlier models.
- A `SessionStart` matcher that lists only some of `startup`, `resume`, `clear`, `compact`, `fork`.

Every rule comes from a mistake that shipped in a real repository. Run it by hand or in CI:

```bash
node plugins/agent-guardrails/scripts/check-settings.mjs <repository root>
```

## What stays in each repository

A plugin cannot ship permission rules, so `permissions.deny` and `permissions.ask` stay in each repository's `.claude/settings.json`. So do the gate command and any repository-specific review rules.

## Limits

- `node` must be on `PATH`; the hooks read `.claude/guardrails.json` with it.
- In a cloud session with several repositories, the session starts above the clones. The gate then runs only for the repository in the input's `cwd`, that is, the one Claude last `cd`-ed into. The tests cover this with a fake input; it has not been tried in a real cloud session.
- Bash permission rules are not a security boundary. A rule anchored at the executable does not catch `bash -c '...'` or an absolute path.

## Tests

```bash
bash plugins/agent-guardrails/tests/stop-gate.test.sh
node --test plugins/agent-guardrails/tests/*.test.mjs
```
