// Shared by the Drift Guard hooks: workspace rules and memory, cached briefly so edits stay fast.
import { inGrok, fromGrok, toGrok } from "./grok.mjs";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync, renameSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir, homedir } from "node:os";
import { join, basename, dirname, resolve, relative, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

// A key that `lintsure send` saved after the workspace accepted it keeps the agent connected in every session, even
// when LINTSURE_API_KEY is not in the agent's shell. The shell's key wins. Removed with: lintsure send --forget.
export const SAVED = (() => {
  try { const j = JSON.parse(readFileSync(join(process.env.LINTSURE_CONFIG_DIR || join(homedir(), ".lintsure"), "credentials.json"), "utf8")); return typeof j?.key === "string" && j.key ? j : {}; } catch { return {}; }
})();
export const API = (process.env.LINTSURE_URL || (!process.env.LINTSURE_API_KEY && SAVED.url) || "https://lintsure.com").replace(/\/$/, "");
export const KEY = process.env.LINTSURE_API_KEY || SAVED.key || "";
// The engine the end-of-task scan runs. One place, so the client header and the scan never disagree.
export const ENGINE = "lintsure@0.3.25";
export const PLUGIN_VERSION = (() => { try { return String(JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version || "0.0.0"); } catch { return "0.0.0"; } })();
/** Who is calling, so the workspace can say when this plugin or engine is out of date. A header old servers ignore. */
export const client = () => `plugin/${PLUGIN_VERSION} engine/${ENGINE.split("@")[1]} agent/${agentName()}`;
export const H = () => ({ authorization: `Bearer ${KEY}`, "content-type": "application/json", "x-lintsure-client": client() });
const dir = join(tmpdir(), "lintsure-drift");
const tag = createHash("sha256").update(KEY).digest("hex").slice(0, 12);

// Notes for the agent that are said once per session (a workspace that can't be reached, a newer version). They ride
// on whatever the hook says next, or on their own when the hook would stay quiet. Only events that read
// additionalContext carry them; Grok Build reads it on tool events only, so there they wait for one.
const NOTES = new Map();
let EVENT = null, SID = null;
export const note = (key, text) => { if (text && !NOTES.has(key)) NOTES.set(key, text); };
function pending() {
  if (!NOTES.size || !/^(SessionStart|UserPromptSubmit|PreToolUse|PostToolUse)$/.test(EVENT || "")) return "";
  if (inGrok() && !/^(PreToolUse|PostToolUse)$/.test(EVENT)) return "";
  const st = state(SID); st.s.said ||= {};
  const out = [...NOTES].filter(([k]) => !st.s.said[k]).map(([k, t]) => { st.s.said[k] = 1; return t; });
  NOTES.clear();
  if (out.length) st.save();
  return out.join("\n");
}
/** A workspace call that failed: says why, once per session. Never throws. 426 carries the server's own words. */
export async function wsFail(r) {
  let why = "it could not be reached";
  if (r?.status === 426) { let m = ""; try { m = String((await r.json()).message || "").slice(0, 300); } catch { /* none */ } if (m) return note("ws", `Lintsure: ${m} Tell the user in one line; the local guards keep working.`); why = "it asks for a newer plugin"; }
  else if (r?.status === 401 || r?.status === 403) why = "the key was not accepted";
  else if (r?.status === 404) why = "the address was not found";
  else if (r?.status >= 500) why = "the workspace had an error";
  else if (r) why = "the reply was not readable";
  note("ws", `Lintsure couldn't reach your workspace (${why}). Tell the user in one line; the local guards keep working.`);
}
const UPDATE = "Tell the user in one line and offer to update it: in Claude Code run /plugin, open Marketplaces, lintsure, and update.";
const newer = (a, b) => { const p = (v) => (String(v).match(/^(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number); const x = p(a), y = p(b); if (x.length < 3 || y.length < 3) return false; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
/** Once a day, the plugin.json on GitHub: a newer version is mentioned once. Never updates anything. Off with
 *  LINTSURE_UPDATE_CHECK=off; a failed lookup says nothing. The only call besides the workspace and npm. */
export async function updateCheck() {
  if ((process.env.LINTSURE_UPDATE_CHECK || "").toLowerCase() === "off") return;
  const url = process.env.LINTSURE_UPDATE_URL || "https://raw.githubusercontent.com/lintsure/plugin/main/plugins/lintsure/.claude-plugin/plugin.json";
  const f = join(dir, `update-${createHash("sha256").update(url).digest("hex").slice(0, 12)}.json`);
  let c = {}; try { c = JSON.parse(readFileSync(f, "utf8")); } catch { /* first look */ }
  if (!(Date.now() - (c.at || 0) < 86_400_000)) {
    try {
      const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
      c = { at: Date.now(), latest: r.ok ? String((await r.json()).version || "") : c.latest };
    } catch { c = { at: Date.now(), latest: c.latest }; }
    try { mkdirSync(dir, { recursive: true }); writeFileSync(f, JSON.stringify(c)); } catch { /* fine */ }
  }
  if (newer(c.latest, PLUGIN_VERSION)) note("update", `Lintsure plugin ${c.latest} is out (you run ${PLUGIN_VERSION}). ${UPDATE}`);
}

export const quiet = () => { const n = pending(); if (n) say({ hookSpecificOutput: { hookEventName: EVENT, additionalContext: n } }); process.exit(0); };
// In Grok Build the answer is translated to its format (grok.mjs); an answer it would ignore is not printed.
/** For a guard that crashed. Grok Build lets the action through unless a hook says deny in so many words, so before a
 *  tool runs there the guard says it: an action nobody checked is held for the user. Everywhere else it stays silent. */
export const failed = (guard) => (e) => {
  if (inGrok() && /^pretooluse$/i.test(process.env.GROK_HOOK_EVENT || "") && (process.env.LINTSURE_HOOK || "").toLowerCase() !== "off")
    say({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Lintsure ${guard} could not check this action (${String(e?.message ?? e).slice(0, 120)}), so it was held. Tell the user. To switch the guards off, set LINTSURE_HOOK=off.` } });
  quiet();
};
export const say = (o) => {
  const hs = o?.hookSpecificOutput, n = hs ? pending() : "";
  if (n) hs.additionalContext = [hs.additionalContext, n].filter(Boolean).join("\n");
  const out = inGrok() ? toGrok(o) : o; if (out) process.stdout.write(JSON.stringify(out)); process.exit(0); };
// Reports carry a short hash of the session id (never the id itself), so the workspace can group one session's events.
let SESSION = null, CWD = null;
/** For scripts that read their own input: sets the session the log rows and reports carry. */
export const useSession = (id) => { if (id) SESSION = createHash("sha256").update(String(id)).digest("hex").slice(0, 16); };
// The adapters for Codex and Gemini CLI name their agent; Grok Build is known by its own variable; the rest is Claude Code.
export const agentName = () => process.env.LINTSURE_AGENT || (inGrok() ? "grok" : "claude");
export function input() {
  let inp = {}; try { inp = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* empty */ }
  if (inGrok()) inp = fromGrok(inp);
  if (inp.cwd) CWD = inp.cwd;
  EVENT = inp.hook_event_name || null; SID = inp.session_id;
  useSession(inp.session_id);
  if ((process.env.LINTSURE_RECORD || "") === "1") record(inp);
  return inp;
}

// Replay recorder (opt-in, LINTSURE_RECORD=1): saves what a hook was given so a person can label it and the replay
// benchmark (scripts/replay.mjs) can run it against later guard versions. Paths become repo-relative, the session id
// and transcript path are dropped, and anything that looks like a key or token is masked. Stays in .lintsure/replay/.
const KEYLIKE = /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|glpat|npm|AKIA)[-_A-Za-z0-9]{10,}|\beyJ[\w-]{15,}\.[\w-]{10,}\.[\w-]{5,}/g;
export function normalizeForReplay(inp) {
  const root = String(inp.cwd || "").replace(/\\/g, "/");
  const walk = (v) => typeof v === "string" ? (root ? v.replace(/\\/g, "/").split(root + "/").join("") : v).replace(KEYLIKE, "[secret]").slice(0, 20000)
    : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  const { session_id, transcript_path, cwd, ...rest } = inp;
  return walk(rest);
}
function record(inp) {
  try {
    const d = join(inp.cwd || process.cwd(), ".lintsure", "replay");
    mkdirSync(d, { recursive: true });
    appendFileSync(join(d, "inbox.jsonl"), JSON.stringify({ hook: basename(process.argv[1] || ""), input: normalizeForReplay(inp), expect: null }) + "\n");
  } catch { /* fine */ }
}
/** The project a file belongs to: the nearest folder at or above it that has a .lintsure folder. It never looks above
 *  the folder the agent was opened in, because a .lintsure up there belongs to something the user did not open. With
 *  none found, the session folder is the project, as before. Nearest only: an outer project's rules do not apply too. */
export function projectFor(session, file) {
  const top = resolve(session);
  for (let d = dirname(resolve(top, file)); ; d = dirname(d)) {
    const r = relative(top, d);
    if (r.startsWith("..") || isAbsolute(r)) return top; // outside the session folder
    if (existsSync(join(d, ".lintsure"))) return d;
    if (d === top || dirname(d) === d) return top;
  }
}
/** From here on, what this hook logs and reports belongs to this project, not to the folder the agent was opened in. */
export const useProject = (root) => { CWD = root; };
/** Folders one or two levels under a folder that are projects of their own (they have a .lintsure folder). */
export function projectsUnder(root) {
  const out = [], skip = new Set(["node_modules", ".git", "dist", "build", "vendor"]);
  const look = (d, depth) => { let l; try { l = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of l) { if (!e.isDirectory() || e.name.startsWith(".") || skip.has(e.name)) continue; const p = join(d, e.name);
      if (existsSync(join(p, ".lintsure"))) out.push(relative(root, p).replace(/\\/g, "/")); else if (depth < 2) look(p, depth + 1); } };
  look(resolve(root), 1);
  return out.slice(0, 20);
}
export const off = () => (process.env.LINTSURE_HOOK || "").toLowerCase() === "off" || (process.env.LINTSURE_DRIFT || "").toLowerCase() === "off";

/** Per-session state (what was already flagged), kept in the temp folder. */
export function state(session) {
  const f = join(dir, `${tag}-${String(session || "x").replace(/[^\w-]/g, "")}.json`);
  let s = {}; try { s = JSON.parse(readFileSync(f, "utf8")); } catch { /* new session */ }
  return { s, save: () => { try { mkdirSync(dir, { recursive: true }); writeFileSync(f, JSON.stringify(s)); } catch { /* fine */ } } };
}

/** Which project this folder is: its folder name, and its git remote as owner/repo when there is one. */
export function project(root) {
  let repo = "";
  try { repo = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim().replace(/\.git$/, "").replace(/^.*[:/]([^/:]+\/[^/]+)$/, "$1"); } catch { /* no remote */ }
  return { name: basename(root), repo };
}

/** Rules from .lintsure/rules.yml in the repo. A small YAML subset: a "rules:" list of items with one kind key
 *  (avoid, protect, deps, note) plus optional "say" and "in". Anything it can't read is skipped, never fatal. */
export function fileRules(root) {
  let src; try { src = readFileSync(join(root, ".lintsure", "rules.yml"), "utf8"); } catch { return []; }
  const val = (v) => { v = v.trim(); if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } } if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'"); return v.replace(/\s+#.*$/, ""); };
  const items = []; let inRules = false, cur = null;
  for (const raw of src.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue;
    const top = raw.match(/^mode:\s*(quiet|guide|strict)\b/i);
    if (top) { items.mode = top[1].toLowerCase(); continue; }
    if (/^\S/.test(raw)) { inRules = /^rules:\s*$/.test(raw); cur = null; continue; }
    if (!inRules) continue;
    const m = raw.match(/^\s*(-\s+)?([a-z]+):\s*(.*)$/i);
    if (!m) continue;
    if (m[1]) { cur = {}; items.push(cur); }
    if (cur) cur[m[2].toLowerCase()] = val(m[3]);
  }
  const out = items.map((it, i) => {
    const kind = ["avoid", "protect", "deps", "note"].find((k) => k in it);
    if (!kind) return null;
    const v = it[kind], say = it.say || (kind === "note" ? v : ""), except = it.except || null;
    if (kind === "avoid") return { id: `file:${i}`, kind, pattern: v, paths: it.when || it.in || null, except, text: say || `Don't add code matching ${v}.` };
    if (kind === "protect") return { id: `file:${i}`, kind, paths: v, except, text: say || `Don't edit ${v}.` };
    if (kind === "deps") return { id: `file:${i}`, kind, except, text: say || "Don't add new dependencies without asking." };
    // A note with "when:" (or "in:") globs applies only to those files: it's shown when the agent edits one, not in Memory.
    return { id: `file:${i}`, kind, paths: it.when || it.in || null, text: say };
  // "agents: codex, gemini" keeps a rule to those agents. Without it the rule is for every agent.
  }).map((r, i) => r && items[i].agents ? { ...r, agents: String(items[i].agents).toLowerCase().split(/[\s,]+/).filter(Boolean) } : r).filter((r) => r && r.text);
  out.mode = items.mode;
  return out;
}

/** Rules and memory from the workspace, plus the repo's own rules file. Cached for 60 seconds; a stale copy is used
 *  when the workspace can't be reached, and the file rules work with no workspace at all. */
export async function rules(root, fresh = false) {
  const agent = agentName(), every = fileRules(root);
  const p = project(root), local = Object.assign(every.filter((r) => !r.agents || r.agents.includes(agent)), { mode: every.mode });
  const ws = KEY ? await wsRules(p, fresh) : null;
  // The repo's own mode wins, then the workspace setting, then Guide.
  const mode = local.mode || ws?.mode || "guide";
  // Workspace exceptions (one-offs the user agreed to) join the rule's own "except:" paths.
  const all = [...local, ...(ws?.rules || [])].map((r) => {
    const ex = (ws?.exceptions || []).filter((x) => x.rule_id && x.rule_id === r.id).map((x) => x.item);
    return ex.length ? { ...r, except: [r.except, ...ex].filter(Boolean).join(",") } : r;
  });
  return { rules: all, exceptions: ws?.exceptions || [], memory: ws?.memory || null, project: p, mode,
    paused: !!ws?.paused, hold: !!ws?.hold, guards: ws?.guards || {}, reverts: ws?.reverts || [] };
}

/** Workspace switches for one guard (danger, threat, drift, code, end, loop). With no workspace everything stays on.
 *  off: supervision for this agent is paused, or the guard is turned off. mode: 0 asks the user, 1 tells the agent. */
export function guardSetting(data, guard) {
  const g = data?.guards?.[guard] || {};
  return { off: !!data?.paused || g.enabled === false, mode: g.mode === 1 ? 1 : 0, note: g.note ? String(g.note).slice(0, 500) : "" };
}
/** The workspace circuit breaker: every agent write waits for a person. Pure; returns the PreToolUse answer or null. */
export function holdAnswer(data) {
  if (!data?.hold) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Lintsure: the workspace circuit breaker is on, so every agent write waits for you. Release it in the Lintsure dashboard (Pause all agents) to let agents work on their own again." } };
}
// The workspace sends at most 200 rules. A reply larger than this is not ours or is broken: keep the last good copy.
const MAX_RULES = 1_000_000;
/** Workspace rules for a project (needs LINTSURE_API_KEY), cached for 60 seconds. Exported for the end-of-task scan. */
export async function wsRules(p, fresh) {
  const f = join(dir, `${tag}-rules-${`${p.name}-${p.repo}`.replace(/[^\w-]/g, "")}.json`);
  let cached = null; try { cached = JSON.parse(readFileSync(f, "utf8")); } catch { /* none */ }
  if (cached && !fresh && Date.now() - cached.at < 60_000) return cached.data;
  try {
    const r = await fetch(`${API}/api/v1/rules?target=${encodeURIComponent(p.name)}${p.repo ? `&repo=${encodeURIComponent(p.repo)}` : ""}`, { headers: H(), redirect: "error", signal: AbortSignal.timeout(3000) });
    if (!r.ok) { await wsFail(r); return cached?.data ?? null; }
    if (Number(r.headers.get("content-length")) > MAX_RULES) return cached?.data ?? null;
    const text = await r.text();
    if (text.length > MAX_RULES) return cached?.data ?? null;
    let data; try { data = JSON.parse(text); } catch { await wsFail(r); return cached?.data ?? null; }
    if (data?.client?.update && data.client.message) note("update", `Lintsure: ${String(data.client.message).slice(0, 300)} ${UPDATE}`);
    try { mkdirSync(dir, { recursive: true }); writeFileSync(f, JSON.stringify({ at: Date.now(), data })); } catch { /* fine */ }
    return data;
  } catch { await wsFail(null); return cached?.data ?? null; }
}

// A file that says "lintsure:private" in its first lines is never named in the activity log or repeated by Memory.
const PRIVATE = /lintsure:private/;
// A file outside the project (a temp folder, another drive): its path says nothing about the project and can name the
// user's home folder, so a live catch is sent without it. The local log keeps it: that file stays on the machine, and
// `lintsure send` leaves the path out unless the user adds --outside-paths.
const outside = (rel) => typeof rel === "string" && (rel.startsWith("..") || isAbsolute(rel));
export const placed = (e) => (outside(e.file) ? { ...e, file: undefined, line: undefined } : e);

export function isPrivate(root, rel) {
  if (!rel) return false;
  try { return PRIVATE.test(readFileSync(join(root, rel), "utf8").slice(0, 2000)); } catch { return false; }
}

/** Local activity log: one JSON line per catch, correction, decision or scan in .lintsure/activity.jsonl, with or
 *  without an API key. Kind, rule, file, line, outcome, project and agent only: never code, prompts, secrets or the
 *  reason text. Each row has its own id, so a later upload can skip what was already sent. A rule's number in
 *  rules.yml moves when the file is edited, so ruleKey (a short hash of the rule's words) says which rule it was.
 *  A correction row names the catch the agent went back on. Private files are left out. Rolled over at 1 MB (one
 *  previous file kept). LINTSURE_ACTIVITY=off turns it off. Never throws. */
const ruleKey = (t) => (t ? createHash("sha256").update(String(t)).digest("hex").slice(0, 12) : undefined);
export function activity(root, body) {
  for (const e of body.events || []) e.id ||= randomUUID(); // the caller reads this id back, logged or not
  if (body.passes) body.passesId ||= randomUUID();
  if ((process.env.LINTSURE_ACTIVITY || "").toLowerCase() === "off") return 0;
  const at = new Date().toISOString(), rows = [], who = { agent: agentName(), session: SESSION };
  for (const e of body.events || []) {
    if (isPrivate(root, e.file)) continue;
    rows.push({ at, id: e.id, type: "catch", kind: e.kind, rule: e.ruleId, ruleKey: ruleKey(e.rule), project: e.project, file: e.file, line: e.line, outcome: e.outcome || "caught", ...who });
  }
  for (const id of body.corrected || []) rows.push({ at, id: randomUUID(), type: "correction", catch: id, project: body.project, ...who });
  if (body.change) rows.push({ at, id: randomUUID(), type: "decision", scope: body.change.scope, rule: body.change.ruleId, project: body.change.project, file: isPrivate(root, body.change.item) ? undefined : body.change.item, ...who });
  if (body.passes) rows.push({ at, id: body.passesId, type: "passes", count: body.passes, project: body.project, ...who });
  if (body.scan) rows.push({ at, id: randomUUID(), type: "scan", ...body.scan, ...who });
  if (!rows.length) return 0;
  try {
    const d = join(root, ".lintsure"), f = join(d, "activity.jsonl");
    mkdirSync(d, { recursive: true });
    try { if (statSync(f).size > 1_000_000) renameSync(f, f + ".1"); } catch { /* new file */ }
    appendFileSync(f, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  } catch { /* read-only folder: fine */ }
  return rows.length;
}

export async function report(body) {
  const root = body.root || CWD || process.cwd();
  activity(root, body);
  if (!KEY) return [];
  // What only the local log needs stays off the wire (the folder path, corrected ids, rule words), and a file marked
  // private is not named there either. Each event and pass count keeps its id, so the workspace stores it once
  // even when the user later sends the local log with `lintsure send`.
  const { root: _root, corrected: _corrected, ...rest } = body;
  const events = (body.events || []).map(({ rule: _rule, ...e }) => (isPrivate(root, e.file) ? { ...e, file: undefined, line: undefined, detail: "A catch in a file marked private." } : placed(e)));
  try {
    const r = await fetch(`${API}/api/v1/drift`, { method: "POST", headers: H(), redirect: "error", body: JSON.stringify({ ...rest, events, session: SESSION, agent: agentName() }), signal: AbortSignal.timeout(3000) });
    if (!r.ok) { await wsFail(r); return []; }
    return (await r.json()).ids || [];
  } catch { await wsFail(null); return []; }
}

const normHex = (s) => String(s).toLowerCase().replace(/#([0-9a-f])([0-9a-f])([0-9a-f])\b(?![0-9a-f])/g, "#$1$1$2$2$3$3");
const LOOK = new Set(["off_brand", "duplicate"]);
/** Whether an agreed exception covers this finding. An exception is about one file (item) and one thing in it:
 *  a rule (rule_id) or a colour, font or component (value). One with neither covers only look-and-feel catches in that
 *  file, never protected files, rules, made-up code or packages. */
export function excepted(f, rel, exceptions) {
  return (exceptions || []).some((x) => {
    if (!x.item || !globMatch(rel, x.item)) return false;
    if (x.rule_id) return f.ruleId === x.rule_id;
    if (x.value) return LOOK.has(f.kind) && normHex(f.detail).includes(normHex(x.value));
    return LOOK.has(f.kind);
  });
}

/** Small glob: ** any path, * one segment, a bare folder name matches everything under it. */
export function globMatch(path, globs) {
  return String(globs || "").split(",").map((g) => g.trim().replace(/^\.\//, "")).filter(Boolean).some((g) => {
    if (!/[*?]/.test(g)) return path === g || path.startsWith(g.replace(/\/$/, "") + "/");
    // Runs of "**" and "*" collapse to one ".*", so a glob like **/**/** can't build a slow regex.
    const re = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/(?:\u0000|\[\^\/\]\*)*\u0000(?:\u0000|\[\^\/\]\*)*/g, "\u0000").replace(/\u0000/g, ".*");
    return new RegExp(`^${re}$`).test(path);
  });
}

// Rule patterns come from people and from repos (a cloned project's .lintsure/rules.yml), so a pattern is checked before
// it runs: a repeated group that repeats inside, like (a+)+ or (\w*)*, can take minutes on one line, so it's refused.
// Patterns stay under 500 characters and run on lines cut to 2,000, so even an unusual pattern finishes fast.
export const MAX_PATTERN = 500, MAX_LINE = 2000;
// A repeated group that repeats inside, (a+)+, or that offers overlapping choices, (a|aa)*: both can take exponential time,
// and cutting the line doesn't save an exponential pattern, so both shapes are refused. A character class, [ab]+, is fine.
const NESTED = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\}|\|)(?:[^()\\]|\\.)*\)(?:[+*]|\{\d*,)/;
/** A rule's pattern as a regex, or the reason it can't be used. Pure. */
export function safePattern(src, flags = "") {
  const p = String(src ?? "");
  if (!p) return { error: "The pattern is empty." };
  if (p.length > MAX_PATTERN) return { error: `The pattern is longer than ${MAX_PATTERN} characters.` };
  if (NESTED.test(p)) return { error: "The pattern repeats a group that repeats inside or offers choices, like (a+)+ or (a|b)*, which can take minutes on a single line. Write it without the repeated group, for example with a character class like [ab]+." };
  try { return { re: new RegExp(p, flags) }; } catch (e) { return { error: `The pattern isn't a valid regular expression: ${e.message}` }; }
}
// The hard limit: patterns run in a worker thread that is stopped when its time is up, so no pattern, however it is
// written, can hold up an edit or a dry run. The shape check above rejects most bad patterns before this point.
const WORKER = `
const { parentPort, workerData: w } = require("node:worker_threads");
for (const r of w.rules) {
  const re = new RegExp(r.pattern, r.flags || "");
  w.texts.forEach((text, i) => {
    let hit = null;
    for (const line of String(text).split("\\n")) { const m = line.slice(0, w.max).match(re); if (m) { hit = m[0]; break; } }
    parentPort.postMessage({ key: i + ":" + r.id, hit });
  });
  parentPort.postMessage({ ruleDone: r.id });
}
parentPort.postMessage({ done: true });`;
/** Runs each rule's pattern on each text in a worker, stopped after `ms`. Returns hits keyed "<text index>:<rule id>"
 *  (the matched text, or null) and the ids of rules that didn't finish in time. Async; never throws. */
export function matchRules(rules, texts, ms = 1000) {
  return new Promise((resolve) => {
    const hits = new Map(), finished = new Set(), slow = () => rules.map((r) => r.id).filter((id) => !finished.has(id));
    if (!rules.length) return resolve({ hits, slow: [] });
    let w, timer;
    const end = () => { clearTimeout(timer); w?.terminate().catch(() => {}); resolve({ hits, slow: slow() }); };
    try { w = new Worker(WORKER, { eval: true, workerData: { rules, texts, max: MAX_LINE } }); } catch { return resolve({ hits, slow: slow() }); }
    timer = setTimeout(end, ms);
    w.on("message", (m) => { if (m.done) end(); else if (m.ruleDone) finished.add(m.ruleDone); else hits.set(m.key, m.hit); });
    w.on("error", end);
  });
}
/** The first match of `re` in `text`, line by line, each line cut to MAX_LINE. Pure. */
export function matchLines(re, text) {
  for (const line of String(text).split("\n")) { const m = line.slice(0, MAX_LINE).match(re); if (m) return m; }
  return null;
}
