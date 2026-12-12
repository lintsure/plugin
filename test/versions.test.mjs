// Version contract: the client header, failures said once, and the update notice. Local servers only, never the network.
import "./offline.mjs"; // first: see that file
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "lintsure", "hooks");
const VERSION = JSON.parse(readFileSync(join(HOOKS, "..", ".claude-plugin", "plugin.json"), "utf8")).version;
const cwd = mkdtempSync(join(tmpdir(), "ls-ver-"));

/** A local server: handler(req) -> [status, body]. Records each request's path and client header. */
async function serve(handler) {
  const seen = [];
  const s = createServer((req, res) => { seen.push({ url: req.url, client: req.headers["x-lintsure-client"] }); const [code, body] = handler(req); res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => s.close() };
}
/** Runs a hook as the agent would; returns what it printed (parsed) as one string of context. */
function run(file, env, session, args = [], input = { cwd, session_id: session, hook_event_name: "SessionStart", source: "startup" }) {
  return new Promise((resolve) => {
    const p = execFile(process.execPath, [join(HOOKS, file), ...args], { env: { ...process.env, LINTSURE_ACTIVITY: "off", LINTSURE_API_KEY: "", ...env } }, (_e, out) => {
      let o = {}; try { o = JSON.parse(out || "{}"); } catch { /* none */ }
      resolve(o.hookSpecificOutput?.additionalContext || "");
    });
    p.stdin.end(JSON.stringify(input));
  });
}
const key = () => `lsk_test_${randomUUID()}`;

test("workspace calls carry the plugin, engine and agent versions", async () => {
  const ws = await serve(() => [200, { rules: [] }]);
  try {
    await run("remember.mjs", { LINTSURE_API_KEY: key(), LINTSURE_URL: ws.url }, randomUUID());
    const engine = /lintsure@([\d.]+)/.exec(readFileSync(join(HOOKS, "lib.mjs"), "utf8"))[1];
    assert.ok(ws.seen.some((r) => r.url.startsWith("/api/v1/rules")));
    for (const r of ws.seen) assert.equal(r.client, `plugin/${VERSION} engine/${engine} agent/claude`);
  } finally { ws.close(); }
});

test("a key the workspace refuses is said once per session, and the hook carries on", async () => {
  const ws = await serve(() => [401, { error: "unauthorized" }]);
  try {
    const env = { LINTSURE_API_KEY: key(), LINTSURE_URL: ws.url }, s = randomUUID();
    assert.match(await run("remember.mjs", env, s), /couldn't reach your workspace \(the key was not accepted\)/);
    assert.doesNotMatch(await run("remember.mjs", env, s), /couldn't reach/);
  } finally { ws.close(); }
});

test("an unreachable workspace is said once, also through the Codex adapter", async () => {
  const env = { LINTSURE_API_KEY: key(), LINTSURE_URL: "http://127.0.0.1:9" }, s = randomUUID();
  assert.match(await run("agents.mjs", env, s, ["codex", "remember"]), /couldn't reach your workspace \(it could not be reached\)/);
  assert.doesNotMatch(await run("agents.mjs", env, s, ["codex", "remember"]), /couldn't reach/);
});

test("426 passes on the server's own message", async () => {
  const ws = await serve(() => [426, { error: "upgrade_required", message: "This plugin is too old for your workspace; update it." }]);
  try { assert.match(await run("remember.mjs", { LINTSURE_API_KEY: key(), LINTSURE_URL: ws.url }, randomUUID()), /This plugin is too old for your workspace; update it\./); }
  finally { ws.close(); }
});

test("local mode says nothing and calls no workspace", async () => {
  const ws = await serve(() => [401, {}]);
  try {
    assert.equal(await run("remember.mjs", { LINTSURE_URL: ws.url }, randomUUID()), "");
    assert.equal(ws.seen.length, 0);
  } finally { ws.close(); }
});

test("a newer plugin on GitHub is mentioned; same, older, off and unreachable say nothing", async () => {
  const gh = await serve((req) => [200, { version: { "/newer": "99.0.0", "/same": VERSION, "/older": "0.0.1" }[req.url] }]);
  try {
    const check = (path, extra = {}) => run("remember.mjs", { LINTSURE_UPDATE_CHECK: "on", LINTSURE_UPDATE_URL: `${gh.url}${path}`, ...extra }, randomUUID());
    const out = await check("/newer");
    assert.match(out, new RegExp(`Lintsure plugin 99\\.0\\.0 is out \\(you run ${VERSION.replace(/\./g, "\\.")}\\)\\..*offer to update`));
    for (const p of ["/same", "/older"]) assert.doesNotMatch(await check(p), /is out/);
    const before = gh.seen.length;
    assert.doesNotMatch(await check("/newer", { LINTSURE_UPDATE_CHECK: "off" }), /is out/);
    assert.equal(gh.seen.length, before, "off makes no call");
    assert.doesNotMatch(await run("remember.mjs", { LINTSURE_UPDATE_CHECK: "on", LINTSURE_UPDATE_URL: `http://127.0.0.1:9/${randomUUID()}` }, randomUUID()), /is out/);
  } finally { gh.close(); }
});

test("the workspace's update notice is said once, and not twice when GitHub says the same", async () => {
  const ws = await serve(() => [200, { rules: [], client: { latest: { plugin: "99.0.0" }, update: true, message: "Lintsure plugin 99.0.0 is out (this agent runs 0.3.13)." } }]);
  const gh = await serve(() => [200, { version: "99.0.0" }]);
  try {
    const env = { LINTSURE_API_KEY: key(), LINTSURE_URL: ws.url, LINTSURE_UPDATE_CHECK: "on", LINTSURE_UPDATE_URL: `${gh.url}/${randomUUID()}` }, s = randomUUID();
    const first = await run("remember.mjs", env, s);
    assert.equal(first.match(/offer to update/g)?.length, 1);
    assert.doesNotMatch(await run("remember.mjs", env, s), /is out/);
  } finally { ws.close(); gh.close(); }
});
