// Edits an agent makes with a shell command (a script, sed -i, a redirect) never pass the edit tools, so Drift Guard
// never saw them. This finds the files a command changed and hands each to Drift Guard as if it had been edited.
// Notes only: the command has already run, so nothing here refuses or asks.
// shortcut: git says what changed, so a folder that is not a git repository is not covered; upgrade to a file-time
// walk if that matters. Other agents (Gemini CLI, Codex, Grok Build) are not wired to this yet.
import { execFileSync } from "node:child_process";
import { existsSync, statSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAX = 5;
const SRC = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rs|go|rb|php|java|kt|cs|css|scss|html?|json|ya?ml|toml|sql|sh|ps1|md)$/i;
// Commands that can write a file. Everything else (ls, git status, a build that only reads) is left alone.
const WRITES = />|\btee\b|\bsed\s+(?:-\w*\s+)*-\w*i|\b(?:node|python3?|perl|ruby|deno|bun|mv|cp|patch)\b|\b(?:Set-Content|Add-Content|Out-File|Copy-Item|Move-Item)\b|\bgit\s+(?:apply|am)\b/i;
// git moving the tree changes many files that nobody wrote just now.
const MOVES = /\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch|merge|pull|rebase|cherry-pick|stash|reset|restore|revert|clone)\b/;
const git = (cwd, args) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 4000, maxBuffer: 4_000_000 }); } catch { return ""; } };
// Git Bash writes D:\x as /d/x; Node on Windows reads that as a folder named d.
const win = (p) => (process.platform === "win32" ? p.replace(/^\/([a-zA-Z])\//, "$1:/") : p);

export const mayWrite = (cmd) => WRITES.test(String(cmd || "")) && !MOVES.test(String(cmd || ""));

/** Files changed since `since` (ms) in the git repositories the command worked in: the opened folder, and any folder
 *  the command names. Each comes with the text that is new in it. At most MAX, with the count of the rest. */
export function changedBy(opened, cmd, since) {
  const dirs = new Set([resolve(opened)]);
  for (const m of String(cmd || "").matchAll(/"([^"\n]+)"|'([^'\n]+)'|(\S+)/g)) {
    if (dirs.size > 6) break;
    const p = resolve(opened, win(m[1] || m[2] || m[3]));
    try { if (existsSync(p) && statSync(p).isDirectory()) dirs.add(p); } catch { /* not a path */ }
  }
  const tops = new Set();
  for (const d of dirs) { const t = git(d, ["rev-parse", "--show-toplevel"]).trim(); if (t) tops.add(resolve(t)); }
  const files = [];
  for (const top of tops) {
    for (const l of git(top, ["status", "--porcelain", "-uall"]).split("\n")) {
      const st = l.slice(0, 2), rel = l.slice(3).replace(/^"|"$/g, "").split(" -> ").pop();
      if (!rel || st.includes("D") || !SRC.test(rel) || /(^|\/)\.lintsure\//.test(rel)) continue;
      const abs = join(top, rel);
      try { if (statSync(abs).mtimeMs < since - 1500 || statSync(abs).size > 300_000) continue; } catch { continue; }
      let text = "";
      if (st === "??") { try { text = readFileSync(abs, "utf8"); } catch { continue; } }
      else text = git(top, ["diff", "-U0", "HEAD", "--", rel]).split("\n").filter((x) => x.startsWith("+") && !x.startsWith("+++")).map((x) => x.slice(1)).join("\n");
      if (text.trim()) files.push({ abs, text, hash: createHash("sha256").update(text).digest("hex").slice(0, 16) });
    }
  }
  return { files: files.slice(0, MAX), more: Math.max(0, files.length - MAX) };
}

/** Runs Drift Guard on one changed file, as an edit that added `text`. Returns what it said, or "". */
export function driftOn(inp, file) {
  try {
    const out = execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "drift-guard.mjs")], {
      input: JSON.stringify({ ...inp, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file.abs, old_string: "", new_string: file.text } }),
      encoding: "utf8", timeout: 8000, stdio: ["pipe", "pipe", "ignore"],
    });
    const o = out ? JSON.parse(out) : {};
    return o.hookSpecificOutput?.additionalContext || o.reason || "";
  } catch { return ""; } // Drift Guard fails open
}
