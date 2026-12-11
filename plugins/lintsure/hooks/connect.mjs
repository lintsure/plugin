#!/usr/bin/env node
// Tells the workspace what this project is and sends it the local log (.lintsure/activity.jsonl), so the dashboard
// shows the project's history from before it was connected. Only with LINTSURE_API_KEY: without a key it does nothing.
// Started in the background at session start; also runs by hand: node connect.mjs [folder].
// Sent: project facts (folder name, git remote, branch, languages, versions, which guards are on) and the log's
// catch, correction and pass-count rows as they are. The log holds no code and no reason text.
// LINTSURE_HISTORY=off turns it off. Silent on any error; what was not sent goes with the next session.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { API, KEY, project, projectsUnder, agentName } from "./lib.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const disabled = () => !KEY || (process.env.LINTSURE_HISTORY || "").toLowerCase() === "off" || (process.env.LINTSURE_HOOK || "").toLowerCase() === "off";
// Progress lives in the temp folder beside the session state, never in the project: one file per key and project.
const markFile = (root) => join(tmpdir(), "lintsure-drift", `${hash(KEY)}-history-${hash(resolve(root))}.json`);
const readMark = (root) => { try { return JSON.parse(readFileSync(markFile(root), "utf8")); } catch { return {}; } };
const saveMark = (root, m) => { try { mkdirSync(join(tmpdir(), "lintsure-drift"), { recursive: true }); writeFileSync(markFile(root), JSON.stringify(m)); } catch { /* fine */ } };

/** Starts the upload as its own process and returns at once, so a slow network never holds up the agent. */
export function connectInBackground(root) {
  if (disabled()) return;
  try { spawn(process.execPath, [fileURLToPath(import.meta.url), root], { detached: true, stdio: "ignore", windowsHide: true }).unref(); } catch { /* fine */ }
}

// Only an answer that is JSON and says ok counts: a web page with status 200 is not the workspace agreeing.
async function post(path, body) {
  try {
    const r = await fetch(`${API}${path}`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, redirect: "error", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    let j = null; try { j = await r.json(); } catch { /* not JSON */ }
    return { status: r.status, ok: r.ok && j?.ok === true, max: Number(j?.max ?? j?.historyRows) || 0 };
  } catch { return { status: 0, ok: false, max: 0 }; }
}

function facts(root) {
  const p = project(root), has = (f) => existsSync(join(root, f)), on = (v) => (process.env[v] || "").toLowerCase() !== "off";
  let branch = ""; try { branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim(); } catch { /* no git */ }
  let plugin = ""; try { plugin = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version; } catch { /* a copied install has no manifest */ }
  return { name: p.name, repo: p.repo, branch, plugin, agent: agentName(),
    languages: [has("tsconfig.json") && "typescript", has("package.json") && "javascript", (has("pyproject.toml") || has("requirements.txt")) && "python", has("Cargo.toml") && "rust"].filter(Boolean),
    guards: [on("LINTSURE_DRIFT") && "drift", on("LINTSURE_DANGER") && "danger", on("LINTSURE_THREAT") && "threat", on("LINTSURE_LOOP") && "loop"].filter(Boolean) };
}

/** The rows worth sending, oldest first: the rolled-over file, then the current one, in the order they were written
 *  (a correction has to arrive after its catch). */
function rows(root, since) {
  const out = [];
  for (const f of ["activity.jsonl.1", "activity.jsonl"]) {
    let text = ""; try { text = readFileSync(join(root, ".lintsure", f), "utf8"); } catch { continue; }
    for (const l of text.split(/\r?\n/)) { try { const r = JSON.parse(l); if (r?.at && ["catch", "correction", "passes"].includes(r.type) && (!since || r.at >= since)) out.push(r); } catch { /* a broken line */ } }
  }
  return out;
}

const WAIT = Number(process.env.LINTSURE_RETRY_MS) || 20_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectOne(root, deadline) {
  const mark = readMark(root);
  // Another window started the same upload a moment ago: leave it to that one.
  if (mark.running && Date.now() - mark.running < 10 * 60_000) return;
  saveMark(root, { ...mark, running: Date.now() });
  const f = facts(root), reg = await post("/api/v1/project", f);
  // A key that may not write (scan-only, or refused) ends it here, and so does a workspace that can't be reached or
  // does not know this address yet. Nothing is marked as sent, so a later session tries again.
  let since = mark.since || "", chunk = reg.max || 40;
  if (![401, 403, 404, 0].includes(reg.status)) {
    const all = rows(root, since);
    for (let i = 0; i < all.length && Date.now() < deadline; ) {
      const part = all.slice(i, i + chunk), r = await post("/api/v1/history", { project: f.name, rows: part });
      if (r.status === 429) { await sleep(WAIT); continue; }
      if (!r.ok) break;
      // Confirmed up to this row. The next run starts from the same moment again: the workspace drops repeats.
      since = part[part.length - 1].at; i += part.length;
      saveMark(root, { since, running: Date.now() });
    }
  }
  saveMark(root, { since });
}

export async function connect(root) {
  if (disabled()) return;
  const deadline = Date.now() + 10 * 60_000;
  // Projects of their own one or two folders down keep their own log, so each is sent under its own name. The opened
  // folder itself counts only when it is a project (it has .lintsure or .git), not when it just holds projects.
  const isProject = (d) => existsSync(join(d, ".lintsure")) || existsSync(join(d, ".git"));
  for (const r of [root, ...projectsUnder(root).map((p) => join(root, p))]) if (isProject(r)) await connectOne(r, deadline);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) connect(resolve(process.argv[2] || process.cwd())).catch(() => {});
