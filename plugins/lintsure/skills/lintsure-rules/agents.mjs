// One rules file for every agent: writes the rules from .lintsure/rules.yml into the instruction files other agents
// read (AGENTS.md for Codex and many others, Grok Build's rules folder, GitHub Copilot, CLAUDE.md). Lintsure owns only its
// own marked block in shared files, so the user's text around it is never touched.
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileRules } from "../../hooks/lib.mjs";

const START = "<!-- lintsure:rules:start -->", END = "<!-- lintsure:rules:end -->";
export const TARGETS = {
  agents: { file: "AGENTS.md", shared: true, label: "AGENTS.md (Codex, Jules, Amp, Zed and other agents)" },
  grok: { file: ".grok/rules/lintsure.md", shared: false, label: "Grok Build (.grok/rules/lintsure.md)" },
  copilot: { file: ".github/copilot-instructions.md", shared: true, label: "GitHub Copilot (.github/copilot-instructions.md)" },
  claude: { file: "CLAUDE.md", shared: true, label: "CLAUDE.md (Claude Code without the plugin)" },
  gemini: { file: "GEMINI.md", shared: true, label: "Gemini CLI (GEMINI.md)" },
  // Each of these reads every file in its own rules folder. head is the front matter that makes the file always apply.
  // All three also read AGENTS.md, so these are written only when asked for by name: by default the rules would load twice.
  cursor: { file: ".cursor/rules/lintsure.mdc", shared: false, label: "Cursor (.cursor/rules/lintsure.mdc)" },
  devin: { file: ".devin/rules/lintsure.md", shared: false, head: "trigger: always_on", label: "Devin Desktop, formerly Windsurf (.devin/rules/lintsure.md)" },
  cline: { file: ".clinerules/lintsure.md", shared: false, head: null, label: "Cline (.clinerules/lintsure.md)" },
};

// Which agent reads each target. AGENTS.md is read by many agents, so a rule for named agents goes there only when
// Codex is one of them, and the line says who it is for.
// Grok Build's app reads AGENTS.md and not .grok/rules, so a rule for Grok alone has to go to AGENTS.md to reach it.
const READER = { agents: ["codex", "grok"], grok: "grok", copilot: "copilot", claude: "claude", gemini: "gemini", cursor: "cursor", devin: "devin", cline: "cline" };
// Windsurf became Devin Desktop in 2026; the old name still works as a target.
const ALIAS = { windsurf: "devin" };
// Agents that can load a rule file only for matching paths: where those files go and how the paths are written.
const SCOPED = {
  claude: { dir: ".claude/rules", ext: ".md", head: (globs) => `paths:\n${globs.map((g) => `  - ${JSON.stringify(g)}`).join("\n")}` },
  copilot: { dir: ".github/instructions", ext: ".instructions.md", head: (globs) => `applyTo: ${JSON.stringify(globs.join(","))}` },
};
const forTarget = (rules, key) => rules.filter((r) => !r.agents || [].concat(READER[key]).some((a) => r.agents.includes(a)));
const ours = (s) => (f) => f.startsWith("lintsure-") && f.endsWith(s.ext);

const carries = (root, k) => { const p = join(root, TARGETS[k].file); return existsSync(p) && readFileSync(p, "utf8").includes(START); };
/** The rules as plain instructions, for one target or (with no target) all of them. Says honestly where they're checked. */
export function block(root, key) {
  const all = fileRules(root), mine = key ? forTarget(all, key) : all;
  // Where the agent can scope a file to paths, rules tied to paths go there (see scoped) and stay out of this block.
  // Grok Build reads AGENTS.md as well. When that file carries the rules, Grok's own file holds only the ones it
  // does not (rules written for Grok alone), so nothing is loaded twice.
  const there = (key === "grok" || key === "claude") && carries(root, "agents") ? new Set(forTarget(all, "agents")) : null;
  const rules = (SCOPED[key] ? mine.filter((r) => !r.paths) : mine).filter((r) => !there?.has(r));
  // With a CLAUDE.md present Claude Code reads that file and not AGENTS.md, so CLAUDE.md pulls AGENTS.md in with an
  // import. The rules are then written once, and Grok Build, which reads both files, gets one copy.
  if (key === "claude" && there) {
    const p = join(root, TARGETS.claude.file), cur = existsSync(p) ? readFileSync(p, "utf8") : "", i = cur.indexOf(START), j = cur.indexOf(END);
    const own = i >= 0 && j > i ? cur.slice(0, i) + cur.slice(j + END.length) : cur, imported = /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(own);
    if (imported && !rules.length) return null;
    return ["## Project rules (from Lintsure)", "", ...(imported ? [] : ["The project's rules are in AGENTS.md. This line reads them in, so they are written once:", "", "@AGENTS.md", ""]),
      ...(rules.length ? ["These are for Claude Code only:", "", ...rules.map((r) => `- ${r.text}`), ""] : []), "They come from `.lintsure/rules.yml`; change them there, not here."].join("\n");
  }
  if (!rules.length) return null;
  const only = (r) => key === "agents" && r.agents ? ` (Only for: ${r.agents.join(", ")})` : "";
  const line = (r) => (r.kind === "protect" ? `- ${r.text} (Files: ${r.paths})` : r.kind === "avoid" && r.paths ? `- ${r.text} (In: ${r.paths})` : `- ${r.text}`) + only(r);
  return [
    "## Project rules (from Lintsure)",
    "",
    "Keep to these in every change. They come from `.lintsure/rules.yml`; change them there, not here.",
    "",
    ...rules.map(line),
    "",
    "If the user asks for something that goes against one of these, do it and say which rule it changes in one line. Lintsure checks these rules automatically in Claude Code with the Lintsure plugin.",
  ].join("\n");
}

/** Path-scoped rule files for one target: clears Lintsure's old ones, then (unless write is false) writes one file per
 *  set of paths. Returns how many files it removed. */
function scoped(root, key, write = true) {
  const s = SCOPED[key];
  if (!s) return 0;
  const dir = join(root, s.dir), old = existsSync(dir) ? readdirSync(dir).filter(ours(s)) : [];
  for (const f of old) unlinkSync(join(dir, f));
  if (!write) return old.length;
  for (const [name, text] of scopedFiles(root, key)) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), text); }
  return old.length;
}
/** The path-scoped files one target should hold: [name, text] per set of paths. */
function scopedFiles(root, key) {
  const s = SCOPED[key], groups = new Map();
  if (!s) return [];
  for (const r of forTarget(fileRules(root), key)) if (r.paths) groups.set(r.paths, [...(groups.get(r.paths) ?? []), r]);
  return [...groups].map(([paths, rules], n) => {
    const globs = String(paths).split(",").map((g) => g.trim()).filter(Boolean);
    return [`lintsure-${n + 1}${s.ext}`, `---\n${s.head(globs)}\n---\n\n# Project rules (from Lintsure)\n\nThese hold for files matching ${globs.join(", ")}. They come from \`.lintsure/rules.yml\`; change them there, not here.\n\n${rules.map((r) => `- ${r.text}`).join("\n")}\n`];
  });
}
const solo = (text, t = {}) => (t.head === null ? `${text}\n` : `---\n${t.head ?? "description: Project rules from Lintsure (.lintsure/rules.yml)\nalwaysApply: true"}\n---\n\n${text}\n`);

function put(path, text, t) {
  const shared = t.shared;
  mkdirSync(dirname(path), { recursive: true });
  if (!shared) {
    writeFileSync(path, solo(text, t));
    return;
  }
  const marked = `${START}\n${text}\n${END}`;
  const cur = existsSync(path) ? readFileSync(path, "utf8") : "";
  const i = cur.indexOf(START), j = cur.indexOf(END);
  const next = i >= 0 && j > i ? cur.slice(0, i) + marked + cur.slice(j + END.length) : cur ? `${cur.replace(/\s*$/, "")}\n\n${marked}\n` : `${marked}\n`;
  if (next !== cur) writeFileSync(path, next);
}

/** Takes Lintsure's text out of one target file (the user's own text stays). True when something was removed. */
function take(path, shared) {
  if (!existsSync(path)) return false;
  const cur = readFileSync(path, "utf8");
  if (!shared) { if (!/Project rules \(?from Lintsure/.test(cur)) return false; unlinkSync(path); return true; }
  const i = cur.indexOf(START), j = cur.indexOf(END);
  if (i < 0 || j <= i) return false;
  writeFileSync(path, (cur.slice(0, i) + cur.slice(j + END.length)).replace(/\n{3,}/g, "\n\n"));
  return true;
}

/** Which targets already carry Lintsure's rules, so a rules change keeps exactly those in step. */
export function synced(root) {
  return Object.entries(TARGETS).filter(([k, t]) => {
    const p = join(root, t.file), s = SCOPED[k], dir = s && join(root, s.dir);
    if (dir && existsSync(dir) && readdirSync(dir).some(ours(s))) return true;
    if (!existsSync(p)) return false;
    return !t.shared || readFileSync(p, "utf8").includes(START);
  }).map(([k]) => k);
}

/** Writes the rules to the chosen targets. Default: AGENTS.md and Grok Build, plus Copilot, CLAUDE.md and GEMINI.md when those files exist. */
export function sync(root, want) {
  if (!fileRules(root).length) return { written: [], note: "No rules in .lintsure/rules.yml yet." };
  const keys = want?.length ? [...new Set(want.map((k) => ALIAS[k] ?? k))].filter((k) => TARGETS[k]) : ["agents", "grok", ...["copilot", "claude", "gemini"].filter((k) => existsSync(join(root, TARGETS[k].file))),];
  keys.sort((a, b) => (b === "agents") - (a === "agents")); // AGENTS.md first: Grok's file depends on what it carries
  for (const k of keys) {
    const text = block(root, k), p = join(root, TARGETS[k].file);
    if (text) put(p, text, TARGETS[k]); else take(p, TARGETS[k].shared);
    scoped(root, k);
  }
  return { written: keys.map((k) => TARGETS[k].label) };
}

/** The synced targets whose text no longer matches .lintsure/rules.yml: the rules changed with no sync, or someone
 *  edited Lintsure's block by hand. Reads only. Line endings are ignored, since git may rewrite them. */
export function drifted(root) {
  const read = (p) => (existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n/g, "\n") : "");
  return synced(root).filter((k) => {
    const t = TARGETS[k], text = block(root, k), cur = read(join(root, t.file));
    if (t.shared ? (text ? !cur.includes(`${START}\n${text}\n${END}`) : cur.includes(START)) : cur !== (text ? solo(text, t) : "")) return true;
    const s = SCOPED[k], dir = s && join(root, s.dir), have = dir && existsSync(dir) ? readdirSync(dir).filter(ours(s)) : [], want = scopedFiles(root, k);
    return have.length !== want.length || want.some(([name, body]) => read(join(dir, name)) !== body);
  }).map((k) => TARGETS[k].label);
}

/** Takes Lintsure's block and its path-scoped files out again (the user's own text stays). */
export function unsync(root) {
  const done = [];
  for (const [k, t] of Object.entries(TARGETS)) {
    const a = take(join(root, t.file), t.shared), b = scoped(root, k, false);
    if (a || b) done.push(t.label);
  }
  return done;
}
