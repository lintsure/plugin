// The upload of a project's facts and local log, against a stand-in workspace on localhost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const run = promisify(execFile), HERE = dirname(fileURLToPath(import.meta.url)), HOOKS = join(HERE, "..", "plugins", "lintsure", "hooks");

/** A stand-in workspace. `answer(path, n)` may return { status, body, wait } for the nth call to a path. */
async function workspace(answer = () => null) {
  const calls = [], count = {};
  const srv = createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", async () => {
      const n = (count[req.url] = (count[req.url] || 0) + 1), a = answer(req.url, n) || {};
      if (req.method === "POST") calls.push({ path: req.url, body: JSON.parse(raw || "{}"), auth: req.headers.authorization });
      if (a.wait) await new Promise((r) => setTimeout(r, a.wait));
      const known = ["/api/v1/project", "/api/v1/history"].includes(req.url);
      res.writeHead(a.status ?? (known ? 200 : 404), { "content-type": "application/json" });
      res.end(a.body ?? JSON.stringify(known ? { ok: true, max: 40, historyRows: 40 } : { error: "not_found" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { calls, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
}
function projectWithLog(n, name = "shop") {
  const root = join(mkdtempSync(join(tmpdir(), "ls-connect-")), name), rows = [];
  mkdirSync(join(root, ".lintsure"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  for (let i = 0; i < n; i++) rows.push({ at: new Date(Date.UTC(2026, 10, 1, 9, 0, i)).toISOString(), id: `id-${String(i).padStart(6, "0")}`, type: i % 10 === 9 ? "correction" : "catch", ...(i % 10 === 9 ? { catch: `id-${String(i - 1).padStart(6, "0")}` } : { kind: "made_up", file: `src/f${i}.ts`, line: i + 1, outcome: "caught" }), project: name, agent: "claude" });
  rows.push({ at: "2026-11-01T10:00:00.000Z", id: "scan-0001", type: "scan", open: 1 }, { at: "2026-11-01T10:00:01.000Z", id: "dec-00001", type: "decision", scope: "one-off" });
  writeFileSync(join(root, ".lintsure", "activity.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return root;
}
// Each test gets its own temp folder, so one test's progress file is never another's.
const envFor = (url, key = "lsk_test_key") => { const t = mkdtempSync(join(tmpdir(), "ls-connect-tmp-")); return { ...process.env, LINTSURE_API_KEY: key, LINTSURE_URL: url, LINTSURE_RETRY_MS: "30", LINTSURE_HISTORY: "", LINTSURE_HOOK: "", TEMP: t, TMP: t, TMPDIR: t }; };
const connect = (root, env) => run("node", [join(HOOKS, "connect.mjs"), root], { env });

test("with no key, nothing is sent", async () => {
  const ws = await workspace(), root = projectWithLog(5);
  await connect(root, envFor(ws.url, ""));
  await connect(root, { ...envFor(ws.url), LINTSURE_HISTORY: "off" });
  assert.equal(ws.calls.length, 0);
  await ws.close();
});

test("the project registers once and its log goes up in order, 40 rows at a time, then never again", async () => {
  const ws = await workspace(), root = projectWithLog(95), env = envFor(ws.url);
  await connect(root, env);
  const reg = ws.calls.filter((c) => c.path === "/api/v1/project"), hist = ws.calls.filter((c) => c.path === "/api/v1/history");
  assert.equal(reg.length, 1);
  assert.equal(reg[0].auth, "Bearer lsk_test_key");
  assert.deepEqual({ name: reg[0].body.name, languages: reg[0].body.languages, agent: reg[0].body.agent }, { name: "shop", languages: ["javascript"], agent: "claude" });
  assert.deepEqual(hist.map((c) => c.body.rows.length), [40, 40, 15]);
  const sent = hist.flatMap((c) => c.body.rows);
  assert.deepEqual(sent.map((r) => r.id), Array.from({ length: 95 }, (_, i) => `id-${String(i).padStart(6, "0")}`), "file order, scan and decision rows left out");
  assert.ok(hist.every((c) => c.body.project === "shop"));
  // A second session has only the last confirmed moment to send again, which the workspace drops.
  await connect(root, env);
  assert.deepEqual(ws.calls.filter((c) => c.path === "/api/v1/history").slice(3).map((c) => c.body.rows.length), [1]);
  await ws.close();
});

test("a folder that only holds projects is not one: each project inside goes under its own name", async () => {
  const ws = await workspace(), a = projectWithLog(3, "billing"), parent = dirname(a);
  mkdirSync(join(parent, "blog", ".lintsure"), { recursive: true });
  writeFileSync(join(parent, "blog", ".lintsure", "activity.jsonl"), JSON.stringify({ at: "2026-11-02T09:00:00.000Z", id: "blog-0001", type: "catch", kind: "rule", file: "post.md", outcome: "caught" }) + "\n");
  mkdirSync(join(parent, "notes"));
  await connect(parent, envFor(ws.url));
  assert.deepEqual(ws.calls.filter((c) => c.path === "/api/v1/project").map((c) => c.body.name).sort(), ["billing", "blog"]);
  assert.deepEqual(ws.calls.filter((c) => c.path === "/api/v1/history").map((c) => [c.body.project, c.body.rows.length]).sort(), [["billing", 3], ["blog", 1]]);
  await ws.close();
});

test("told to slow down, it waits and finishes", async () => {
  const ws = await workspace((p, n) => (p === "/api/v1/history" && n === 2 ? { status: 429, body: '{"error":"slow_down"}' } : null)), root = projectWithLog(50);
  await connect(root, envFor(ws.url));
  assert.deepEqual(ws.calls.filter((c) => c.path === "/api/v1/history").map((c) => c.body.rows.length), [40, 10, 10]);
  await ws.close();
});

test("an answer that is not the workspace saying ok marks nothing as sent", async () => {
  const ws = await workspace((p, n) => (n === 1 ? { status: 200, body: "<html>hello</html>" } : null)), root = projectWithLog(10), env = envFor(ws.url);
  await connect(root, env);
  assert.equal(ws.calls.filter((c) => c.path === "/api/v1/history").length, 1, "stops at the first chunk that was not confirmed");
  await connect(root, env);
  assert.deepEqual(ws.calls.filter((c) => c.path === "/api/v1/history").at(-1).body.rows.length, 10, "the whole log goes again");
  await ws.close();
});

test("a key that may not write is not tried further", async () => {
  const ws = await workspace(() => ({ status: 403, body: '{"error":"scope"}' })), root = projectWithLog(10);
  await connect(root, envFor(ws.url));
  assert.equal(ws.calls.filter((c) => c.path === "/api/v1/history").length, 0);
  await ws.close();
});

test("the session-start hook returns while the workspace is still answering", async () => {
  const ws = await workspace((p) => (p === "/api/v1/project" ? { wait: 2500 } : null)), root = projectWithLog(3), env = envFor(ws.url);
  const started = Date.now(), child = execFile("node", [join(HOOKS, "remember.mjs")], { env });
  child.stdin.end(JSON.stringify({ session_id: "c1", cwd: root, hook_event_name: "SessionStart", source: "startup" }));
  await new Promise((r) => child.on("close", r));
  assert.ok(Date.now() - started < 2400, `hook took ${Date.now() - started} ms`);
  for (let i = 0; i < 80 && !ws.calls.some((c) => c.path === "/api/v1/history"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(ws.calls.some((c) => c.path === "/api/v1/history"), "the upload carried on after the hook returned");
  await ws.close();
});

// The two repos agree only on field names, so what the plugin sends is run through the dashboard's own import code.
const DASH = join(HERE, "..", "..", "dashboard");
test("what is sent is what the dashboard's import reads", { skip: !existsSync(join(DASH, "worker", "history.ts")) && "the dashboard repo is not beside this one" }, async () => {
  const { DatabaseSync } = await import("node:sqlite"), { readFileSync } = await import("node:fs");
  const { importRows, registerProject } = await import(pathToFileURL(join(DASH, "worker", "history.ts")).href);
  const sql = new DatabaseSync(":memory:");
  sql.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY); INSERT INTO workspaces VALUES ('w1')");
  for (const m of ["0015_rules_drift", "0017_repos", "0023_agent_followthrough", "0036_local_history"])
    for (const st of readFileSync(join(DASH, "migrations", `${m}.sql`), "utf8").split(/;\s*$/m)) { try { sql.exec(st); } catch { /* a table this test has no use for */ } }
  const stmt = (q, args = []) => ({ bind: (...a) => stmt(q, a), run: () => ({ meta: { changes: Number(sql.prepare(q).run(...args).changes) } }) });
  const db = { prepare: (q) => stmt(q), batch: async (l) => l.map((s) => s.run()) }, who = { ws: "w1", keyId: "k1", agent: "laptop" };
  const ws = await workspace(), root = projectWithLog(30);
  await connect(root, envFor(ws.url));
  for (const c of ws.calls) {
    if (c.path === "/api/v1/project") assert.equal(await registerProject(db, who, c.body), null);
    else await importRows(db, who, c.body.project, c.body.rows, ["made_up"], { made_up: "used code that doesn't exist" });
  }
  assert.deepEqual({ ...sql.prepare("SELECT name, languages, guards FROM repos").get() }, { name: "shop", languages: "javascript", guards: "drift,danger,threat,loop" });
  assert.deepEqual(sql.prepare("SELECT outcome, COUNT(*) AS n FROM drift_events GROUP BY outcome ORDER BY outcome").all().map((r) => ({ ...r })), [{ outcome: "logged", n: 24 }, { outcome: "returned", n: 3 }]);
  assert.equal(sql.prepare("SELECT created_at FROM drift_events ORDER BY created_at LIMIT 1").get().created_at, "2026-11-01 09:00:00");
  await ws.close();
});
