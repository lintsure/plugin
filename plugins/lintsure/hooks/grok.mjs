// Grok Build runs Claude Code plugin hooks as they are (it loads Claude Code plugins on its own), but it speaks its own
// dialect. These two functions translate, so every guard works there unchanged:
// - In: camelCase fields (hookEventName, sessionId, toolName, toolInput) and Grok's tool names become the Claude Code
//   shape the guards read: run_terminal_command -> Bash, search_replace -> Edit, write_file -> Write, read_file -> Read.
// - Out: Grok reads only a top-level { decision: "deny", reason } before a tool runs and has no "ask", so an ask becomes
//   a deny that tells the agent to ask the user. Notes go out as additionalContext, which Grok shows the agent on tool
//   events only (PreToolUse, PostToolUse); on SessionStart, UserPromptSubmit and Stop it ignores what a hook prints.
// Grok sets GROK_HOOK_EVENT on every hook it runs; that is how a hook knows it is there.
export const inGrok = () => !!process.env.GROK_HOOK_EVENT;

const TOOLS = { Shell: "Bash", StrReplace: "Edit", run_terminal_command: "Bash", search_replace: "Edit", write_file: "Write", create_file: "Write", edit_file: "Edit", read_file: "Read", list_dir: "LS", grep: "Grep" };

/** Grok's hook event -> the Claude Code event the guards read. Already-Claude-shaped input passes through untouched. */
export function fromGrok(ev) {
  if (!ev || typeof ev !== "object") return ev;
  const out = { ...ev }, fill = (o, k, v) => { if (o[k] === undefined && v !== undefined) o[k] = v; };
  fill(out, "hook_event_name", ev.hookEventName ?? process.env.GROK_HOOK_EVENT);
  fill(out, "session_id", ev.sessionId ?? process.env.GROK_SESSION_ID);
  fill(out, "cwd", ev.workspaceRoot ?? process.env.GROK_WORKSPACE_ROOT);
  const name = ev.tool_name ?? ev.toolName;
  if (name) out.tool_name = TOOLS[name] ?? name;
  const ti = ev.tool_input ?? ev.toolInput;
  if (ti && typeof ti === "object") {
    const t = { ...ti };
    fill(t, "file_path", ti.path ?? ti.target_file ?? ti.filePath);
    fill(t, "old_string", ti.oldString);
    fill(t, "new_string", ti.newString);
    fill(t, "content", ti.contents ?? ti.text);
    fill(t, "command", ti.cmd);
    out.tool_input = t;
  }
  return out;
}

/** A guard's Claude Code-style answer -> what Grok reads. Null means say nothing. */
export function toGrok(o) {
  if (!o || typeof o !== "object") return null;
  const hs = o.hookSpecificOutput || {}, decision = hs.permissionDecision, reason = hs.permissionDecisionReason || o.reason || "";
  const note = hs.additionalContext || "";
  if (decision === "deny" || decision === "ask" || o.decision === "block") {
    const why = decision === "ask" ? `${reason}\nAsk the user before doing this, and go ahead only if they agree.` : reason;
    // Claude's shape rides along for the day Grok reads it; Grok itself acts on the top-level decision.
    return { decision: "deny", reason: why, ...(note ? { additionalContext: note } : {}), hookSpecificOutput: hs };
  }
  return note ? { additionalContext: note, hookSpecificOutput: hs } : null;
}
