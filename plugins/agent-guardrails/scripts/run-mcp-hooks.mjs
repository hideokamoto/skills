#!/usr/bin/env node
// Runs a repository's own PreToolUse and PostToolUse command hooks for MCP tools in the
// cloud sessions where Claude Code does not load .claude/settings.json: threads of a
// project, and sessions with several repositories.
// https://code.claude.com/docs/en/claude-projects.md (What threads pick up from your repositories)
//
// A repository opts in with {"mcpHooks": true} in .claude/guardrails.json. The hooks stay in
// its .claude/settings.json, so a session that does load the settings needs nothing else.
// To keep such a session from running them twice, the repository sets
// env.AGENT_GUARDRAILS_SETTINGS in the same settings.json: Claude Code applies env and hooks
// together, so the value is present exactly when the hooks are already loaded.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Below the timeout in hooks/hooks.json. If Claude Code stopped this script instead, a deny
// from another hook would be lost with it.
export const MAX_TIMEOUT_SECONDS = 50;
const LOADED_MARKER = "AGENT_GUARDRAILS_SETTINGS";
const UNSUPPORTED = ["if", "async", "asyncRewake"];
const EVENTS = ["PreToolUse", "PostToolUse"];
const EXACT_MATCHER = /^[A-Za-z0-9_\-\s,|]*$/;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function gitRoot(dir) {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    if (current === path.dirname(current)) return null;
  }
}

/** The session's directory, the clones directly below it, and the repository around cwd. */
function candidates(projectDir, cwd) {
  const below = fs
    .readdirSync(projectDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectDir, entry.name));
  const around = cwd && fs.existsSync(cwd) ? gitRoot(cwd) : null;
  const dirs = [projectDir, ...below, ...(around ? [around] : [])];
  return [...new Set(dirs.map((dir) => fs.realpathSync(dir)))];
}

/** The matcher rules in https://code.claude.com/docs/en/hooks.md */
function matches(matcher, tool) {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (EXACT_MATCHER.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === tool);
  return new RegExp(matcher).test(tool);
}

function hooksFor(repo, event, tool) {
  const guardrails = path.join(repo, ".claude", "guardrails.json");
  if (!fs.existsSync(guardrails) || readJson(guardrails).mcpHooks !== true) return [];
  const settings = readJson(path.join(repo, ".claude", "settings.json"));
  const marker = settings.env?.[LOADED_MARKER];
  if (marker && process.env[LOADED_MARKER] === marker) return [];
  return (settings.hooks?.[event] ?? [])
    .filter((group) => matches(group.matcher, tool))
    .flatMap((group) => group.hooks ?? [])
    .filter((handler) => handler.type === "command" && typeof handler.command === "string")
    .map((handler) => ({ repo, handler, env: settings.env }));
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** What is wrong with the fields that merge reads, or undefined. */
function invalidField(output, event) {
  const specific = output.hookSpecificOutput;
  if (specific !== undefined && !(isObject(specific) && specific.hookEventName === event)) return "hookSpecificOutput";
  const { permissionDecision, permissionDecisionReason, additionalContext } = specific ?? {};
  const { decision, reason, systemMessage, stopReason } = output;
  if (![undefined, "allow", "deny", "ask"].includes(permissionDecision)) return "permissionDecision";
  if (![undefined, "approve", "block"].includes(decision)) return "decision";
  if (![undefined, true, false].includes(output.continue)) return "continue";
  const texts = { permissionDecisionReason, additionalContext, reason, systemMessage, stopReason };
  return Object.keys(texts).find((key) => texts[key] !== undefined && typeof texts[key] !== "string");
}

/** Stdout as Claude Code reads it: one JSON object, or plain text that has no effect here. */
function parseOutput(stdout, event) {
  const text = stdout.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return undefined;
  const output = JSON.parse(text);
  const field = invalidField(output, event);
  if (field) throw new Error(`"${field}" has a value that is not supported`);
  return output;
}

/** A failure blocks only for a hook that asks for it, as in Claude Code. */
function failure({ repo, handler }, what) {
  const args = [handler.args].flat().filter((arg) => typeof arg === "string");
  const text = `${repo}: ${[handler.command, ...args].join(" ")}: ${what}`;
  return handler.onFailure === "block" ? { output: { decision: "block", reason: text } } : { error: text };
}

function runHook({ repo, handler, env }, input, cwd, event) {
  const seconds = Math.min(handler.timeout ?? MAX_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
  const unsupported = UNSUPPORTED.find((field) => handler[field]);
  if (unsupported) return { error: `${repo}: ${handler.command}: not run, "${unsupported}" is not supported` };

  const failed = (what) => failure({ repo, handler }, what);
  if (handler.args !== undefined && !(Array.isArray(handler.args) && handler.args.every((arg) => typeof arg === "string"))) {
    return failed("args must be a list of strings");
  }
  // A function, since a replacement string gives "$&" and "$$" a meaning.
  const fill = (text) => text.replaceAll("${CLAUDE_PROJECT_DIR}", () => repo);
  const [file, args] = handler.args
    ? [fill(handler.command), handler.args.map(fill)]
    : ["sh", ["-c", handler.command]];

  return new Promise((resolve) => {
    // A process group of its own, so that a timeout also stops what the shell started.
    const child = spawn(file, args, {
      cwd,
      detached: true,
      env: { ...process.env, ...env, CLAUDE_PROJECT_DIR: repo },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It ended by itself in the meantime.
      }
      // "close" waits for every holder of the pipes, also one that left the group.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(failed(`timed out after ${seconds}s`));
    }, seconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve(failed(error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 2) return resolve({ output: { decision: "block", reason: stderr.trim() || "Blocked by a hook." } });
      let output;
      try {
        output = parseOutput(stdout, event);
      } catch (error) {
        return resolve(failed(`its output is not valid JSON for a hook: ${error.message}`));
      }
      // Valid JSON decides whatever the exit code, unless the hook asks to block on failure.
      if (code !== 0 && (!output || handler.onFailure === "block")) {
        return resolve(failed(`exit code ${code}\n${stderr.trim()}`));
      }
      resolve({ output });
    });
    child.stdin.on("error", () => {}); // The hook may exit without reading its input.
    child.stdin.end(input);
  });
}

const joined = (parts) => parts.filter(Boolean).join("\n\n");

/** One hook output from several: deny, then ask. An allow is dropped, see the README. */
export function merge(event, outputs, errors) {
  const specific = outputs.map((output) => output.hookSpecificOutput ?? {});
  const blocks = outputs.filter((output) => output.decision === "block").map((output) => output.reason);
  const result = {};
  const hookSpecificOutput = {};

  if (event === "PreToolUse") {
    const reasons = (decision) =>
      specific.filter((s) => s.permissionDecision === decision).map((s) => s.permissionDecisionReason);
    const deny = [...blocks, ...reasons("deny")];
    const ask = reasons("ask");
    if (deny.length > 0 || ask.length > 0) {
      hookSpecificOutput.permissionDecision = deny.length > 0 ? "deny" : "ask";
      hookSpecificOutput.permissionDecisionReason = joined(deny.length > 0 ? deny : ask);
    }
  } else if (blocks.length > 0) {
    result.decision = "block";
    result.reason = joined(blocks);
  }

  const stop = outputs.filter((output) => output.continue === false);
  if (stop.length > 0) {
    result.continue = false;
    result.stopReason = joined(stop.map((output) => output.stopReason));
  }

  const context = joined(specific.map((s) => s.additionalContext));
  if (context) hookSpecificOutput.additionalContext = context;
  if (Object.keys(hookSpecificOutput).length > 0) result.hookSpecificOutput = { hookEventName: event, ...hookSpecificOutput };
  if (Object.keys(result).length === 0 && !outputs.some((output) => output.systemMessage)) return null;

  const message = joined([...outputs.map((output) => output.systemMessage), ...errors]);
  if (message) result.systemMessage = message;
  return result;
}

async function main() {
  // Only in the cloud. On a person's own computer Claude Code loads these hooks itself, after
  // the person trusts the folder, and a clone in a subdirectory must not get around that.
  if (process.env.CLAUDE_CODE_REMOTE !== "true") return;
  const text = fs.readFileSync(0, "utf8");
  const { hook_event_name: event, tool_name: tool, cwd } = JSON.parse(text);
  if (!EVENTS.includes(event) || !tool?.startsWith("mcp__")) return;
  const projectDir = process.env.CLAUDE_PROJECT_DIR || cwd || process.cwd();

  const errors = [];
  const hooks = candidates(projectDir, cwd).flatMap((repo) => {
    try {
      return hooksFor(repo, event, tool);
    } catch (error) {
      errors.push(`${repo}: cannot read .claude/guardrails.json or .claude/settings.json: ${error.message}`);
      return [];
    }
  });
  const workdir = cwd && fs.existsSync(cwd) ? cwd : projectDir;
  // One hook that throws must not lose what the others decided.
  const settled = await Promise.allSettled(hooks.map(async (hook) => runHook(hook, text, workdir, event)));
  const results = settled.map(({ value, reason }, i) => value ?? failure(hooks[i], reason?.message));
  errors.push(...results.flatMap((result) => result.error ?? []));

  const merged = merge(event, results.flatMap((result) => result.output ?? []), errors);
  if (merged) {
    console.log(JSON.stringify(merged));
  } else if (errors.length > 0) {
    // As for a hook that Claude Code runs itself, a failure is reported and does not block.
    console.error(`agent-guardrails: ${errors.join("\n")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
