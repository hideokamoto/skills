import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(pluginRoot, "scripts", "run-mcp-hooks.mjs");
const TOOL = "mcp__cms__update_draft";

function workspace(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-hooks-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A repository whose settings.json runs each source as a node script on the event. */
function repo(parent, name, { event = "PreToolUse", matcher = "^mcp__cms__", sources = [], guardrails = { mcpHooks: true }, env, handler = {} } = {}) {
  const dir = path.join(parent, name);
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".git"));
  const hooks = sources.map((source, i) => {
    fs.writeFileSync(path.join(dir, `hook${i}.mjs`), source);
    return { type: "command", command: `node "$CLAUDE_PROJECT_DIR"/hook${i}.mjs`, ...handler };
  });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ env, hooks: { [event]: [{ matcher, hooks }] } }));
  if (guardrails) fs.writeFileSync(path.join(dir, ".claude", "guardrails.json"), JSON.stringify(guardrails));
  return dir;
}

function run(projectDir, { cwd = projectDir, event = "PreToolUse", tool = TOOL, input = {}, env = {} } = {}) {
  const base = { ...process.env };
  delete base.AGENT_GUARDRAILS_SETTINGS;
  const result = spawnSync("node", [script], {
    input: JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input, cwd }),
    encoding: "utf8",
    env: { ...base, CLAUDE_CODE_REMOTE: "true", CLAUDE_PROJECT_DIR: projectDir, ...env },
  });
  return { status: result.status, stderr: result.stderr, out: result.stdout.trim() ? JSON.parse(result.stdout) : null };
}

const decide = (permissionDecision, reason) =>
  `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "${permissionDecision}", permissionDecisionReason: "${reason}" } }));`;

test("a deny from a repository below the session's directory blocks the call", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { sources: [decide("deny", "too flat")] });
  const { status, out } = run(dir);
  assert.equal(status, 0);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /too flat/);
});

test("the session's own directory, and the repository around cwd, are searched too", (t) => {
  const dir = workspace(t);
  const self = repo(dir, "self", { sources: [decide("deny", "self")] });
  assert.equal(run(self).out.hookSpecificOutput.permissionDecision, "deny");
  const elsewhere = workspace(t);
  fs.mkdirSync(path.join(self, "a", "b"), { recursive: true });
  assert.equal(run(elsewhere, { cwd: path.join(self, "a", "b") }).out.hookSpecificOutput.permissionDecision, "deny");
});

test("the hook gets the event on stdin and its own repository as CLAUDE_PROJECT_DIR", (t) => {
  const dir = workspace(t);
  const source = `import fs from "node:fs";
    const i = JSON.parse(fs.readFileSync(0, "utf8"));
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: [i.tool_name, i.tool_input.id, process.env.CLAUDE_PROJECT_DIR, process.cwd()].join(" ") } }));`;
  const books = repo(dir, "books", { sources: [source] });
  const reason = run(dir, { input: { id: 7 } }).out.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes(`${TOOL} 7 ${books} ${dir}`), reason);
});

test("a repository that has not opted in is left alone", (t) => {
  const dir = workspace(t);
  repo(dir, "none", { sources: [decide("deny", "x")], guardrails: null });
  repo(dir, "gate-only", { sources: [decide("deny", "x")], guardrails: { gate: "true" } });
  repo(dir, "truthy", { sources: [decide("deny", "x")], guardrails: { mcpHooks: "yes" } });
  assert.deepEqual(run(dir), { status: 0, stderr: "", out: null });
});

test("a matcher that does not match, and a tool that is not an MCP tool, run nothing", (t) => {
  const dir = workspace(t);
  repo(dir, "regex", { matcher: "^mcp__other__", sources: [decide("deny", "x")] });
  repo(dir, "exact", { matcher: "mcp__cms__update", sources: [decide("deny", "x")] });
  repo(dir, "all", { matcher: "*", sources: [decide("deny", "x")] });
  assert.equal(run(dir).out.hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(run(dir, { tool: "Bash" }), { status: 0, stderr: "", out: null });
  fs.rmSync(path.join(dir, "all"), { recursive: true });
  assert.deepEqual(run(dir), { status: 0, stderr: "", out: null });
});

test("matchers: a list of exact names, an empty matcher, and a missing one", (t) => {
  for (const matcher of [`Bash|${TOOL}`, `Bash, ${TOOL}`, "", "*", undefined]) {
    const dir = workspace(t);
    repo(dir, "books", { matcher, sources: [decide("deny", "x")] });
    if (matcher === undefined) {
      const file = path.join(dir, "books", ".claude", "settings.json");
      const settings = JSON.parse(fs.readFileSync(file, "utf8"));
      delete settings.hooks.PreToolUse[0].matcher;
      fs.writeFileSync(file, JSON.stringify(settings));
    }
    assert.equal(run(dir).out?.hookSpecificOutput.permissionDecision, "deny", String(matcher));
  }
});

test("deny wins over ask, and ask reasons are joined", (t) => {
  const dir = workspace(t);
  repo(dir, "a", { sources: [decide("ask", "first"), decide("ask", "second")] });
  const ask = run(dir).out.hookSpecificOutput;
  assert.equal(ask.permissionDecision, "ask");
  assert.match(ask.permissionDecisionReason, /first[\s\S]*second/);
  repo(dir, "b", { sources: [decide("deny", "third")] });
  const deny = run(dir).out.hookSpecificOutput;
  assert.equal(deny.permissionDecision, "deny");
  assert.equal(deny.permissionDecisionReason, "third");
});

test("an allow is not passed on, so a cloned repository cannot approve a call", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { sources: [decide("allow", "x")] });
  assert.deepEqual(run(dir), { status: 0, stderr: "", out: null });
});

test("exit code 2 blocks with the hook's stderr", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { sources: [`console.error("cat: x: No such file"); process.exit(2);`] });
  const out = run(dir).out.hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /No such file/);
});

test("a crash or a timeout is reported and does not hide another hook's deny", (t) => {
  const dir = workspace(t);
  repo(dir, "crash", { sources: [`throw new Error("boom")`] });
  const alone = run(dir);
  assert.equal(alone.status, 1);
  assert.match(alone.stderr, /crash.*exit code 1[\s\S]*boom/);
  repo(dir, "slow", { sources: [`setTimeout(() => {}, 30000)`], handler: { timeout: 0.5 } });
  const slow = run(dir);
  assert.match(slow.stderr, /slow.*timed out after 0.5s/);
  repo(dir, "deny", { sources: [decide("deny", "kept")] });
  const mixed = run(dir);
  assert.equal(mixed.status, 0);
  assert.equal(mixed.out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(mixed.out.systemMessage, /boom/);
});

test("outside a cloud session nothing runs, since a cloned repository is not trusted there", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { sources: [decide("deny", "x")] });
  for (const value of ["", "false"]) {
    assert.deepEqual(run(dir, { env: { CLAUDE_CODE_REMOTE: value } }), { status: 0, stderr: "", out: null });
  }
});

test("a hook with args runs without a shell, with the path placeholder filled in", (t) => {
  const dir = workspace(t);
  const source = `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: process.argv.slice(2).join("|") } }));`;
  const books = repo(dir, "my books", {
    sources: [source],
    handler: { command: "node", args: ["${CLAUDE_PROJECT_DIR}/hook0.mjs", "a b", "$HOME;"] },
  });
  assert.ok(fs.existsSync(path.join(books, "hook0.mjs")));
  assert.equal(run(dir).out?.hookSpecificOutput.permissionDecisionReason, "a b|$HOME;");
});

test("the hook gets the repository's env, and CLAUDE_PROJECT_DIR stays the repository", (t) => {
  const dir = workspace(t);
  const source = `if (process.env.CHECK === "1") { ${decide("deny", "checked")} } else console.error("no env");
    if (!process.env.CLAUDE_PROJECT_DIR.endsWith("books")) process.exit(1);`;
  repo(dir, "books", { sources: [source], env: { CHECK: "1", CLAUDE_PROJECT_DIR: "/elsewhere" } });
  repo(dir, "other", { sources: [`if (process.env.CHECK) process.exit(1);`] });
  const { status, stderr, out } = run(dir);
  assert.deepEqual([status, stderr], [0, ""]);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(out.systemMessage, undefined);
});

test("a timeout does not wait for a process that left the hook's group", (t) => {
  const dir = workspace(t);
  repo(dir, "deny", { sources: [decide("deny", "kept")] });
  repo(dir, "slow", { sources: [""], handler: { command: "setsid sleep 8 & wait", timeout: 0.5 } });
  const started = Date.now();
  const { out } = run(dir);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.systemMessage, /slow.*timed out/);
});

test("output that is not a JSON object is plain text, and a broken object is reported", (t) => {
  const dir = workspace(t);
  repo(dir, "deny", { sources: [decide("deny", "kept")] });
  repo(dir, "text", { sources: ["[null]", "null", '"x"', "saved"].map((text) => `console.log(${JSON.stringify(text)})`) });
  const plain = run(dir);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.out.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(plain.out.systemMessage, undefined);
  repo(dir, "broken", { sources: [`console.log("{ not json }")`] });
  const broken = run(dir);
  assert.equal(broken.out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(broken.out.systemMessage, /broken.*not valid JSON/);
});

test("onFailure: block turns a crash, a timeout and a missing program into a block", (t) => {
  for (const handler of [{ command: "exit 1" }, { command: "sleep 8", timeout: 0.3 }, { command: "no-such-program", args: [] }]) {
    const dir = workspace(t);
    repo(dir, "books", { sources: [""], handler: { ...handler, onFailure: "block" } });
    const { status, out } = run(dir);
    assert.equal(status, 0);
    assert.equal(out?.hookSpecificOutput.permissionDecision, "deny", JSON.stringify(handler));
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /books/);
  }
});

test("a hook with wrong args fails alone and does not hide another hook's deny", (t) => {
  for (const args of [[1], "x", { 0: "x" }, [null], [{ toString: null }]]) {
    const dir = workspace(t);
    repo(dir, "deny", { sources: [decide("deny", "kept")] });
    repo(dir, "wrong", { sources: [""], handler: { command: "true", args } });
    const { status, out } = run(dir);
    assert.equal(status, 0, JSON.stringify(args));
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /kept/);
    assert.match(out.systemMessage, /wrong.*args/);
  }
  for (const handler of [{ command: "true", args: [1] }, { command: "true", args: { toString: null } }, { command: "a\0b" }]) {
    const dir = workspace(t);
    repo(dir, "strict", { sources: [""], handler: { ...handler, onFailure: "block" } });
    assert.equal(run(dir).out?.hookSpecificOutput.permissionDecision, "deny", JSON.stringify(handler));
  }
});

test("a path with replacement patterns is filled in as it is", (t) => {
  const dir = workspace(t);
  repo(dir, "books$&$$", { sources: [decide("deny", "found")], handler: { command: "node", args: ["${CLAUDE_PROJECT_DIR}/hook0.mjs"] } });
  assert.equal(run(dir).out?.hookSpecificOutput.permissionDecisionReason, "found");
});

test("output with a wrong field is a failure, so onFailure: block applies", (t) => {
  const specific = (fields) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });
  const wrong = [
    specific({ permissionDecision: "denny" }),
    specific({ permissionDecision: "deny", permissionDecisionReason: 1 }),
    specific({ additionalContext: ["x"] }),
    { hookSpecificOutput: "deny" },
    { decision: "blok" },
    { decision: "block", reason: {} },
    { systemMessage: 1 },
    { hookSpecificOutput: { permissionDecision: "deny" } },
    specific({ permissionDecision: "defer" }),
  ];
  for (const output of wrong) {
    const source = `console.log(${JSON.stringify(JSON.stringify(output))})`;
    const dir = workspace(t);
    repo(dir, "books", { sources: [source] });
    const reported = run(dir);
    assert.deepEqual([reported.status, reported.out], [1, null], JSON.stringify(output));
    const strict = workspace(t);
    repo(strict, "books", { sources: [source], handler: { onFailure: "block" } });
    assert.equal(run(strict).out?.hookSpecificOutput.permissionDecision, "deny", JSON.stringify(output));
  }
});

test("a hook with a field the plugin does not support is reported, not skipped in silence", (t) => {
  for (const field of [{ if: "mcp__cms__update_draft" }, { async: true }, { asyncRewake: true }]) {
    const dir = workspace(t);
    repo(dir, "books", { sources: [decide("deny", "x")], handler: field });
    const { status, stderr, out } = run(dir);
    assert.deepEqual([status, out], [1, null]);
    assert.match(stderr, new RegExp(`books.*"${Object.keys(field)[0]}"`));
  }
});

test("a JSON decision counts whatever the exit code, unless onFailure is block", (t) => {
  const source = `${decide("deny", "from json")} process.exitCode = 1;`;
  const dir = workspace(t);
  repo(dir, "books", { sources: [source] });
  assert.equal(run(dir).out?.hookSpecificOutput.permissionDecisionReason, "from json");
  const strict = workspace(t);
  repo(strict, "books", { sources: [`${decide("allow", "x")} process.exitCode = 1;`], handler: { onFailure: "block" } });
  assert.equal(run(strict).out?.hookSpecificOutput.permissionDecision, "deny");
});

test("continue: false is passed on with its reason", (t) => {
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const dir = workspace(t);
    repo(dir, "books", { event, sources: [`console.log(JSON.stringify({ continue: false, stopReason: "stop here" }))`] });
    const { out } = run(dir, { event });
    assert.deepEqual([out?.continue, out?.stopReason], [false, "stop here"]);
  }
});

test("PostToolUse context is passed on", (t) => {
  const dir = workspace(t);
  const say = (s) => `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "${s}" } }));`;
  repo(dir, "books", { event: "PostToolUse", sources: [say("saved"), say("edits")] });
  assert.equal(run(dir).out, null);
  const out = run(dir, { event: "PostToolUse" }).out;
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(out.hookSpecificOutput.additionalContext, /saved[\s\S]*edits/);
});

test("a PostToolUse block is passed on as a block", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { event: "PostToolUse", sources: [`console.log(JSON.stringify({ decision: "block", reason: "undo it" }))`] });
  const out = run(dir, { event: "PostToolUse" }).out;
  assert.equal(out.decision, "block");
  assert.equal(out.reason, "undo it");
});

test("a repository whose settings Claude Code already loaded does not run twice", (t) => {
  const dir = workspace(t);
  repo(dir, "books", { sources: [decide("deny", "x")], env: { AGENT_GUARDRAILS_SETTINGS: "books" } });
  assert.equal(run(dir, { env: { AGENT_GUARDRAILS_SETTINGS: "books" } }).out, null);
  assert.equal(run(dir, { env: { AGENT_GUARDRAILS_SETTINGS: "other" } }).out.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(run(dir).out.hookSpecificOutput.permissionDecision, "deny");
});

test("an opted-in repository with unreadable settings is reported", (t) => {
  const dir = workspace(t);
  const books = repo(dir, "books", { sources: [decide("deny", "x")] });
  fs.writeFileSync(path.join(books, ".claude", "settings.json"), "{");
  const { status, stderr } = run(dir);
  assert.equal(status, 1);
  assert.match(stderr, /books.*settings\.json/);
});

test("the plugin registers the script for MCP tools with room for the longest hook", async () => {
  const { MAX_TIMEOUT_SECONDS } = await import(script);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(pluginRoot, "hooks", "hooks.json"), "utf8"));
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const [group] = hooks[event];
    assert.ok(new RegExp(group.matcher).test(TOOL));
    assert.ok(!new RegExp(group.matcher).test("Bash"));
    assert.match(group.hooks[0].command, /run-mcp-hooks\.mjs/);
    assert.ok(group.hooks[0].timeout > MAX_TIMEOUT_SECONDS);
  }
});
