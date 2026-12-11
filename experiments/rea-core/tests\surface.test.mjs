import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.mjs";
import { makeApp, tmp } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "rea.mjs");

function runCli(argv, env = {}) {
  const out = new PassThrough(), err = new PassThrough();
  const grab = (s) => { let t = ""; s.on("data", (c) => (t += c)); return () => t; };
  const o = grab(out), e = grab(err);
  return main(argv, { stdout: out, stderr: err, stdin: new PassThrough(), env }).then((code) => ({ code, out: o(), err: e() }));
}

test("CLI: doctor, version, usage, unknown command", async () => {
  const d = await runCli(["doctor"]);
  assert.equal(d.code, 0);
  assert.equal(JSON.parse(d.out).ok, true);
  assert.match((await runCli(["--version"])).out, /^0\.1\.0\n$/);
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["frobnicate"])).code, 2);
  assert.equal((await runCli(["--nope"])).code, 2);
});

test("CLI: analysis requires a basis, then runs, then views and compares through files", async () => {
  const app = await makeApp(await tmp());
  const refused = await runCli(["analyze-javascript-application", app]);
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.err).error.code, "authorization_required");

  const ran = await runCli(["analyze-javascript-application", app, "--basis", "owned", "--timings"]);
  assert.equal(ran.code, 0);
  assert.match(ran.err, /"rea_timings"/);
  const dir = await tmp();
  const evFile = path.join(dir, "ev.json");
  await writeFile(evFile, ran.out);

  const reqFile = path.join(dir, "req.json");
  await writeFile(reqFile, JSON.stringify({ source: { kind: "evidence-file", path: evFile }, view: { kind: "page", collection: "modules", offset: 0, limit: 2 } }));
  const view = JSON.parse((await runCli(["inspect-analysis-view", reqFile])).out);
  assert.equal(view.normalized_result.rows.length, 2);
  assert.equal(view.coverage.total, 4);

  const cmp = JSON.parse((await runCli(["compare-artifacts", evFile, evFile])).out);
  assert.equal(cmp.normalized_result.equality, "equal");

  const tr = JSON.parse((await runCli(["trace-application-feature", app, "--terms", "search", "--basis", "owned"])).out);
  assert.equal(tr.normalized_result.files[0].path, "main.js");

  const tampered = JSON.parse(ran.out); tampered.normalized_result.summary.modules = 99;
  const badFile = path.join(dir, "bad.json");
  await writeFile(badFile, JSON.stringify(tampered));
  const bad = await runCli(["compare-artifacts", badFile, evFile]);
  assert.equal(JSON.parse(bad.err).error.code, "evidence_integrity_mismatch");
});

function mcpSession(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "mcp"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, REA_BASIS: "" } });
    let out = "", err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", () => resolve({ replies: out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)), err }));
    for (const m of messages) child.stdin.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
    child.stdin.end();
  });
}

test("MCP over stdio: handshake, catalog, tool call, retained evidence, errors", async () => {
  const app = await makeApp(await tmp());
  const out = path.join(await tmp(), "bundle.json");
  const call = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const { replies, err } = await mcpSession([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "analyze_javascript_application", { path: app }),
    call(4, "analyze_javascript_application", { path: app, basis: "owned" }),
    "{not json",
    { jsonrpc: "2.0", id: 6, method: "nope" },
    call(7, "no_such_tool", {}),
    call(8, "inspect_artifact", { path: 5 }),
  ]);
  assert.equal(err, "");
  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.equal(byId[1].result.protocolVersion, "2025-06-18");
  assert.equal(byId[1].result.serverInfo.name, "rea-core");
  assert.ok(byId[2].result.tools.some((t) => t.name === "analyze_javascript_application"));
  assert.equal(byId[3].result.isError, true);
  assert.equal(JSON.parse(byId[3].result.content[0].text).error.code, "authorization_required");
  const ev = byId[4].result.structuredContent;
  assert.equal(byId[4].result.isError, undefined);
  assert.equal(JSON.parse(byId[4].result.content[0].text).evidence_id, ev.evidence_id);
  assert.equal(byId.null.error.code, -32700);
  assert.equal(byId[6].error.code, -32601);
  assert.equal(byId[7].error.code, -32602);
  assert.match(JSON.parse(byId[8].result.content[0].text).error.message, /path: expected string/);
  // retained-evidence reference works within one session
  const second = await mcpSession([
    call(1, "analyze_javascript_application", { path: app, basis: "owned" }),
  ]);
  assert.equal(second.replies[0].result.structuredContent.evidence_id, ev.evidence_id); // deterministic identity across sessions
  const s3 = await mcpSession([
    call(1, "analyze_javascript_application", { path: app, basis: "owned" }),
    call(2, "inspect_analysis_view", { source: { kind: "retained-evidence", evidence_id: ev.evidence_id }, view: { kind: "summary" } }),
    call(3, "export_evidence_bundle", { path: out }),
    call(4, "export_evidence_bundle", { path: out }),
    call(5, "inspect_analysis_view", { source: { kind: "retained-evidence", evidence_id: "ev_missing" } }),
  ]);
  const r3 = Object.fromEntries(s3.replies.map((r) => [r.id, r]));
  assert.equal(r3[2].result.structuredContent.normalized_result.parent_evidence_id, ev.evidence_id);
  assert.equal(r3[3].result.structuredContent.normalized_result.records, 2);
  assert.equal(JSON.parse(r3[4].result.content[0].text).error.code, "output_exists");
  assert.equal(JSON.parse(r3[5].result.content[0].text).error.code, "evidence_integrity_mismatch");
  assert.equal(JSON.parse(await readFile(out, "utf8")).evidence.length, 2);
});
