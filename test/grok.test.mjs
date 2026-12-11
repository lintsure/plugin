// Grok Build: its events become the Claude Code shape the guards read, and their answers become Grok's.
import "./offline.mjs"; // first: see that file
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromGrok, toGrok } from "../plugins/lintsure/hooks/grok.mjs";

test("Grok's camelCase events and tool names reach the guards as Claude Code's", () => {
  const sh = fromGrok({ hookEventName: "PreToolUse", sessionId: "s1", workspaceRoot: "/w", toolName: "run_terminal_command", toolInput: { command: "rm -rf /" } });
  assert.equal(sh.hook_event_name, "PreToolUse"); assert.equal(sh.session_id, "s1"); assert.equal(sh.cwd, "/w");
  assert.equal(sh.tool_name, "Bash"); assert.equal(sh.tool_input.command, "rm -rf /");
  const ed = fromGrok({ hookEventName: "PostToolUse", toolName: "search_replace", toolInput: { file_path: "a.ts", old_string: "x", new_string: "y" } });
  assert.equal(ed.tool_name, "Edit"); assert.equal(ed.tool_input.new_string, "y");
  assert.equal(fromGrok({ toolName: "read_file", toolInput: { path: "b.ts" } }).tool_input.file_path, "b.ts");
  const claude = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
  assert.deepEqual(fromGrok(claude), claude, "a Claude-shaped event passes through untouched");
});

test("a guard's deny or ask becomes Grok's deny; notes become additionalContext; silence stays silent", () => {
  const ask = toGrok({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Risky" } });
  assert.equal(ask.decision, "deny"); assert.match(ask.reason, /^Risky\nAsk the user/);
  assert.equal(toGrok({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "No" } }).reason, "No");
  assert.deepEqual(toGrok({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Note" } }).additionalContext, "Note");
  assert.equal(toGrok({ hookSpecificOutput: {} }), null);
  assert.equal(toGrok(null), null);
});

test("in Grok Build a guard that crashes before a tool runs says deny; elsewhere, and with the guards off, it stays silent", async () => {
  const { execFileSync } = await import("node:child_process"), { fileURLToPath } = await import("node:url");
  const lib = new URL("../plugins/lintsure/hooks/lib.mjs", import.meta.url).href;
  const run = (env) => execFileSync(process.execPath, ["--input-type=module", "-e", `import { failed } from ${JSON.stringify(lib)}; failed("Danger Guard")(new Error("boom"));`], { env: { ...process.env, GROK_HOOK_EVENT: "", LINTSURE_HOOK: "", ...env }, encoding: "utf8" });
  const out = JSON.parse(run({ GROK_HOOK_EVENT: "PreToolUse" }));
  assert.equal(out.decision, "deny"); assert.match(out.reason, /Danger Guard could not check this action \(boom\)/);
  assert.equal(run({ GROK_HOOK_EVENT: "PostToolUse" }), "");
  assert.equal(run({ GROK_HOOK_EVENT: "PreToolUse", LINTSURE_HOOK: "off" }), "");
  assert.equal(run({}), "");
});
