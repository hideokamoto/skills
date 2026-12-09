#!/usr/bin/env node
// Checks a repository's .claude/settings.json for mistakes that Claude Code accepts
// silently: hooks that can never fire and permission rules that match more or less
// than they appear to.
//
// Usage: check-settings.mjs [repository root]   (default: the current directory)
// Exit code: 1 when there is an error, 0 otherwise. Warnings do not fail the run.
//
// The rules follow https://code.claude.com/docs/en/hooks.md (matcher patterns) and
// https://code.claude.com/docs/en/permissions.md (rule syntax).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOL_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
]);
const SESSION_START_SOURCES = ["startup", "resume", "clear", "compact", "fork"];
const TASK_TOOLS = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "TodoWrite"];
const EXACT_MATCHER = /^[A-Za-z0-9_\-\s,|]*$/;
const PATH_TOOLS = ["Read", "Edit", "Write"];

export function checkSettings(settings, root) {
  const errors = [];
  const warnings = [];

  const permissions = settings.permissions ?? {};
  for (const list of ["allow", "deny", "ask"]) {
    const rules = permissions[list] ?? [];
    for (const rule of rules) {
      if (rule.startsWith("Bash(*")) {
        errors.push(
          `permissions.${list}: "${rule}" starts with "*", so it matches the text anywhere in a ` +
            `command, including a grep or a commit message that mentions it. Anchor the rule at ` +
            `the executable, as in "Bash(wrangler deploy*)", with one rule per launcher.`,
        );
      }
    }
    for (const tool of PATH_TOOLS) {
      for (const rule of rules) {
        const m = rule.match(new RegExp(`^${tool}\\(\\./(.+)\\)$`));
        if (m && !rules.includes(`${tool}(/${m[1]})`)) {
          warnings.push(
            `permissions.${list}: "${rule}" is relative to the current directory, so it stops ` +
              `matching after a cd into a subdirectory. Add "${tool}(/${m[1]})", which is ` +
              `relative to the project root.`,
          );
        }
      }
    }
  }

  const env = settings.env ?? {};
  const hooks = settings.hooks ?? {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, i) => {
      const where = `hooks.${event}[${i}]`;
      const matcher = group.matcher;

      if (TOOL_EVENTS.has(event) && typeof matcher === "string" && matcher !== "" && matcher !== "*") {
        if (EXACT_MATCHER.test(matcher)) {
          for (const name of matcher.split(/[|,]/).map((s) => s.trim()).filter(Boolean)) {
            if (/^[a-z]/.test(name) && !name.startsWith("mcp__")) {
              errors.push(
                `${where}.matcher: "${name}" is compared as an exact tool name, and tool names ` +
                  `start with a capital letter (Bash, Edit, Write). This hook never fires.`,
              );
            }
          }
        } else {
          let regex;
          try {
            regex = new RegExp(matcher);
          } catch (e) {
            errors.push(`${where}.matcher: "${matcher}" is not a valid regular expression, so this hook never fires.`);
          }
          // "Bash(git commit*)" is read as a regex that needs text after "Bash", so it never
          // matches the tool name. "Bash(.*)" does match "Bash" and is left alone.
          const tool = matcher.match(/^([A-Z][A-Za-z]*)\(/)?.[1];
          if (regex && tool && !regex.test(tool)) {
            errors.push(
              `${where}.matcher: "${matcher}" looks like a permission rule. A matcher is matched ` +
                `against the tool name only, and this one does not match "${tool}", so it never ` +
                `fires. Put the tool name in "matcher" and the rule in the handler's "if" field.`,
            );
          }
        }
        const named = TASK_TOOLS.filter((t) => new RegExp(`\\b${t}\\b`).test(matcher));
        if (named.length > 0 && env.CLAUDE_CODE_ENABLE_TODO_TOOLS !== "1") {
          warnings.push(
            `${where}.matcher: ${named.join(", ")} exist by default only on Opus 4.7, Sonnet 4.6, ` +
              `Haiku 4.5 and earlier models, so on newer models this hook never fires. Set ` +
              `env.CLAUDE_CODE_ENABLE_TODO_TOOLS to "1" to keep it working.`,
          );
        }
      }

      if (event === "SessionStart" && typeof matcher === "string" && EXACT_MATCHER.test(matcher) && matcher !== "") {
        const listed = matcher.split(/[|,]/).map((s) => s.trim()).filter(Boolean);
        const missing = SESSION_START_SOURCES.filter((s) => !listed.includes(s));
        if (missing.length > 0) {
          warnings.push(
            `${where}.matcher: "${matcher}" leaves out ${missing.join(", ")}, so this hook does ` +
              `not run in sessions that start that way. Leave the matcher out to run it on every start.`,
          );
        }
      }

      for (const [j, handler] of (group.hooks ?? []).entries()) {
        if (handler.type !== "command" || typeof handler.command !== "string") continue;
        // "$CLAUDE_PROJECT_DIR/a b/x.sh" (quoted as a whole), "$CLAUDE_PROJECT_DIR"/x.sh, or unquoted.
        const m =
          handler.command.match(/^"\$\{?CLAUDE_PROJECT_DIR\}?(\/[^"]+)"/) ??
          handler.command.match(/^"?\$\{?CLAUDE_PROJECT_DIR\}?"?(\/[^\s"]+)/);
        if (!m) continue;
        const script = path.join(root, m[1]);
        if (!fs.existsSync(script)) {
          errors.push(`${where}.hooks[${j}]: "${m[1].slice(1)}" does not exist.`);
        } else {
          try {
            fs.accessSync(script, fs.constants.X_OK);
          } catch {
            errors.push(`${where}.hooks[${j}]: "${m[1].slice(1)}" is not executable.`);
          }
        }
      }
    });
  }

  return { errors, warnings };
}

function main() {
  const root = path.resolve(process.argv[2] ?? ".");
  const file = path.join(root, ".claude", "settings.json");
  if (!fs.existsSync(file)) {
    console.log(`check-settings: ${file} does not exist; nothing to check.`);
    return 0;
  }
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.log(`error: ${file} is not valid JSON: ${e.message}`);
    return 1;
  }
  const { errors, warnings } = checkSettings(settings, root);
  for (const w of warnings) console.log(`warning: ${w}`);
  for (const e of errors) console.log(`error: ${e}`);
  console.log(`check-settings: ${errors.length} error(s), ${warnings.length} warning(s) in ${file}`);
  return errors.length > 0 ? 1 : 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = main();
}
