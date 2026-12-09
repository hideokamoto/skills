// Each case below is a mistake that shipped in a real repository before this check existed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSettings } from "../scripts/check-settings.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-settings-"));

test("a Bash rule that starts with * is an error", () => {
  const { errors } = checkSettings({ permissions: { deny: ["Bash(*wrangler*deploy*)"] } }, root);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /starts with "\*"/);
});

test("a Bash rule anchored at the executable passes", () => {
  const { errors, warnings } = checkSettings(
    { permissions: { deny: ["Bash(wrangler deploy*)", "Bash(pnpm exec wrangler deploy*)"] } },
    root,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("a lowercase tool-event matcher is an error", () => {
  const { errors } = checkSettings({ hooks: { PreToolUse: [{ matcher: "bash", hooks: [] }] } }, root);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /"bash" is compared as an exact tool name/);
});

test("a permission rule used as a matcher is an error", () => {
  const { errors } = checkSettings(
    { hooks: { PreToolUse: [{ matcher: "Bash(git commit*)", hooks: [] }] } },
    root,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /looks like a permission rule/);
});

test("valid tool matchers pass, including regex and mcp names", () => {
  const { errors, warnings } = checkSettings(
    {
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [] },
          { matcher: "Edit|Write", hooks: [] },
          { matcher: "mcp__memory__.*", hooks: [] },
          { matcher: "^Notebook", hooks: [] },
        ],
      },
    },
    root,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("a TaskUpdate matcher without the opt-in warns, and passes with it", () => {
  const hooks = { PostToolUse: [{ matcher: "TaskUpdate", hooks: [] }] };
  assert.equal(checkSettings({ hooks }, root).warnings.length, 1);
  const withOptIn = checkSettings({ hooks, env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" } }, root);
  assert.deepEqual(withOptIn.warnings, []);
});

test("a SessionStart matcher that leaves out fork warns", () => {
  const { warnings } = checkSettings(
    { hooks: { SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [] }] } },
    root,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /leaves out fork/);
});

test("a ./ path rule warns unless the / form is also there", () => {
  assert.equal(checkSettings({ permissions: { deny: ["Read(./.dev.vars)"] } }, root).warnings.length, 1);
  const both = checkSettings({ permissions: { deny: ["Read(./.dev.vars)", "Read(/.dev.vars)"] } }, root);
  assert.deepEqual(both.warnings, []);
});

test("a hook script under the project that is missing or not executable is an error", () => {
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts", "plain.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(root, "scripts", "ok.sh"), "#!/bin/sh\n", { mode: 0o755 });
  const handler = (p) => ({ type: "command", command: `"$CLAUDE_PROJECT_DIR"/${p}` });
  const { errors } = checkSettings(
    { hooks: { Stop: [{ hooks: [handler("scripts/missing.sh"), handler("scripts/plain.sh"), handler("scripts/ok.sh")] }] } },
    root,
  );
  assert.equal(errors.length, 2);
  assert.match(errors[0], /missing\.sh" does not exist/);
  assert.match(errors[1], /plain\.sh" is not executable/);
});
