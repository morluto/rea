import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { compareArtifacts } from "../src/compare.mjs";
import { canonical, makeEvidence, verifyEvidence } from "../src/evidence.mjs";
import { ReaError } from "../src/errors.mjs";
import { detectFormat, inspectArtifact } from "../src/providers/artifact.mjs";
import { analyzeJavaScriptApplication } from "../src/providers/javascript.mjs";
import { inspectWebPage } from "../src/providers/web.mjs";
import { resolveAuthorization } from "../src/scope.mjs";
import { traceApplicationFeature } from "../src/trace.mjs";
import { projectView } from "../src/views.mjs";
import { buildAsar, makeApp, tmp, APP_FILES } from "./helpers.mjs";

const AUTH = resolveAuthorization({ basis: "owned", env: {} });
const sample = (extra = {}) => makeEvidence({ operation: "t", subject: {}, provider: "p", authority: "observed", confidence: "high", authorization: AUTH, result: { rows: [1, 2, 3, 4, 5], ...extra }, coverage: { status: "complete" } });

test("canonical JSON is order-independent and drops undefined", () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: undefined }] }), '{"a":[2,{"d":1}],"b":1}');
});

test("evidence digest verifies and detects tampering", () => {
  const ev = sample();
  assert.equal(verifyEvidence(ev), true);
  assert.equal(verifyEvidence({ ...ev, normalized_result: { rows: [9] } }), false);
  assert.equal(verifyEvidence({ ...ev, evidence_id: "ev_0000000000000000" }), false);
  assert.throws(() => makeEvidence({ operation: "t", authority: "guess", coverage: { status: "complete" } }), TypeError);
});

test("authorization gate refuses without a valid basis", () => {
  assert.throws(() => resolveAuthorization({ env: {} }), (e) => e instanceof ReaError && e.code === "authorization_required");
  assert.throws(() => resolveAuthorization({ basis: "because", env: {} }), /authorization/i);
  assert.equal(resolveAuthorization({ env: { REA_BASIS: "preservation" } }).basis, "preservation");
});

test("detectFormat recognises common containers and tolerates truncated headers", () => {
  const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf[4] = 2; elf[5] = 1; elf.writeUInt16LE(3, 16); elf.writeUInt16LE(62, 18);
  assert.deepEqual(detectFormat(elf), { format: "elf", details: { class: 64, endianness: "little", type: "shared-or-pie", machine: "x86-64" } });
  const pe = Buffer.alloc(256); pe.write("MZ"); pe.writeUInt32LE(128, 0x3c); pe.write("PE\0\0", 128, "latin1"); pe.writeUInt16LE(0x8664, 132);
  assert.equal(detectFormat(pe).details.machine, "x86-64");
  assert.equal(detectFormat(Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])).format, "wasm");
  assert.equal(detectFormat(Buffer.from([0, 0x61, 0x73, 0x6d])).format, "wasm");
  assert.equal(detectFormat(Buffer.from("SQLite format 3\0", "latin1")).format, "sqlite");
  assert.equal(detectFormat(Buffer.from("SQLite format 3\0" + "\x10\x00".padEnd(8, "\0"), "latin1")).format, "sqlite");
  assert.equal(detectFormat(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])).format, "gzip");
  assert.equal(detectFormat(Buffer.from("plain text file here")).format, "unknown");
});

test("inspectArtifact hashes the whole file and reports partial coverage honestly", async () => {
  const dir = await tmp();
  const file = path.join(dir, "blob.bin");
  const body = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(5 * 1024 * 1024, 65)]);
  await writeFile(file, body);
  const ev = await inspectArtifact(file, AUTH);
  assert.equal(ev.subject.sha256, createHash("sha256").update(body).digest("hex"));
  assert.equal(ev.normalized_result.format, "gguf");
  assert.equal(ev.coverage.status, "partial");
  assert.ok(ev.limitations.some((l) => /first 4194304 bytes/.test(l)));
  await assert.rejects(inspectArtifact(dir, AUTH), (e) => e.code === "invalid_request");
  await assert.rejects(inspectArtifact(path.join(dir, "nope"), AUTH), (e) => e.code === "input_not_found");
});

test("JavaScript analysis finds imports, Electron boundaries, risks and unknowns", async () => {
  const dir = await makeApp(await tmp());
  const ev = await analyzeJavaScriptApplication(dir, AUTH);
  const r = ev.normalized_result;
  assert.equal(verifyEvidence(ev), true);
  assert.deepEqual(r.package, { name: "demo-notes", version: "1.2.3", main: "main.js", dependencies: ["@scope/pkg", "lodash"] });
  const main = r.modules.find((m) => m.path === "main.js");
  assert.ok(main.imports.some((i) => i.specifier === "./lib/search" && i.resolved === "lib/search.js"));
  assert.ok(r.summary.external_packages.includes("electron") && r.summary.external_packages.includes("lodash"));
  const kinds = (k) => r.electron_boundaries.filter((b) => b.kind === k);
  assert.equal(kinds("ipc").length, 2);
  assert.ok(kinds("ipc").some((b) => b.side === "main" && b.method === "handle" && b.channel === "notes:search"));
  assert.ok(kinds("ipc").some((b) => b.side === "renderer" && b.method === "invoke"));
  assert.equal(kinds("context-bridge")[0].name, "notes");
  assert.deepEqual(kinds("web-preference").filter((b) => b.risky).map((b) => b.name).sort(), ["contextIsolation", "nodeIntegration"]);
  assert.equal(kinds("shell-open-external").length, 1);
  assert.ok(ev.unknowns.some((u) => u.file === "main.js" && u.line === 3 && u.reason === "non-literal-specifier"));
  assert.equal(r.summary.unresolved_relative_imports, 1); // ./missing.js
  assert.equal(r.source_maps[0].url, "search.js.map");
  assert.equal(ev.coverage.status, "complete");
});

test("ASAR and directory analyses agree byte-for-byte", async () => {
  const dir = await makeApp(await tmp());
  const asar = path.join(await tmp(), "app.asar");
  await writeFile(asar, buildAsar(APP_FILES));
  const a = await analyzeJavaScriptApplication(dir, AUTH);
  const b = await analyzeJavaScriptApplication(asar, AUTH);
  assert.deepEqual(b.normalized_result.modules, a.normalized_result.modules);
  assert.equal(b.subject.kind, "asar");
  await writeFile(asar, buildAsar(APP_FILES).subarray(0, 40));
  await assert.rejects(analyzeJavaScriptApplication(asar, AUTH), (e) => e.code === "invalid_format");
});

test("symlinks are not followed and make coverage partial", async (t) => {
  const dir = await makeApp(await tmp());
  const { symlink } = await import("node:fs/promises");
  try { await symlink("/etc", path.join(dir, "link-out")); }
  catch (e) { if (["EPERM", "EACCES", "ENOTSUP"].includes(e.code)) return t.skip(`symlink creation unavailable: ${e.code}`); throw e; }
  const ev = await analyzeJavaScriptApplication(dir, AUTH);
  assert.equal(ev.coverage.status, "partial");
  assert.deepEqual(ev.coverage.skipped, [{ path: "link-out", reason: "symlink-not-followed" }]);
});

test("web inspection extracts scripts, forms and endpoints from same-origin scripts only", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/") res.end('<title>Demo</title><form action="/login" method="post"><input name="u"><input name="p" type="password"></form><script src="/app.js"></script><script src="https://cdn.example/x.js"></script><button onclick="go()">x</button><script>fetch("/api/inline")</script>');
    else if (req.url === "/app.js") res.end('fetch("/api/items"); var x=new XMLHttpRequest(); x.open("POST","/api/save"); new WebSocket("wss://h/ws");');
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const ev = await inspectWebPage(`http://127.0.0.1:${server.address().port}/`, AUTH);
    const r = ev.normalized_result;
    assert.equal(r.title, "Demo");
    assert.deepEqual(r.forms[0], { action: "/login", method: "POST", fields: [{ name: "u", type: "text" }, { name: "p", type: "password" }] });
    assert.deepEqual(r.endpoints.map((e) => `${e.kind}:${e.method ?? ""}:${e.url}`).sort(), ["fetch::/api/inline", "fetch::/api/items", "websocket::wss://h/ws", "xhr:POST:/api/save"]);
    assert.equal(r.inline_event_handlers.click, 1);
    assert.equal(ev.coverage.status, "partial");
    assert.deepEqual(ev.unknowns, [{ reason: "cross-origin-not-fetched", url: "https://cdn.example/x.js" }]);
    await assert.rejects(inspectWebPage(`http://127.0.0.1:${server.address().port}/missing`, AUTH), (e) => e.code === "fetch_failed");
  } finally { server.close(); }
});

test("compare concludes equality only with complete coverage", async () => {
  const a = await makeApp(await tmp());
  const b = await makeApp(await tmp());
  const c = await makeApp(await tmp(), { "lib/search.js": "module.exports = {};\n", "extra.js": "1;\n" });
  const [ea, eb, ec] = await Promise.all([a, b, c].map((d) => analyzeJavaScriptApplication(d, AUTH)));
  assert.equal(compareArtifacts(ea, eb, AUTH).normalized_result.equality, "equal");
  const diff = compareArtifacts(ea, ec, AUTH).normalized_result;
  assert.deepEqual([diff.equality, diff.added, diff.changed], ["different", ["extra.js"], ["lib/search.js"]]);
  const partial = makeEvidence({ ...eb, result: eb.normalized_result, coverage: { ...eb.coverage, status: "partial" } });
  assert.equal(compareArtifacts(ea, partial, AUTH).normalized_result.equality, "unknown");
  assert.throws(() => compareArtifacts(ea, { ...eb, digest: "0" }, AUTH), (e) => e.code === "evidence_integrity_mismatch");
});

test("views page with honest coverage", () => {
  const ev = sample();
  const p1 = projectView(ev, { kind: "page", collection: "rows", offset: 0, limit: 2 }, AUTH);
  assert.deepEqual(p1.normalized_result.rows, [1, 2]);
  assert.deepEqual(p1.coverage, { status: "page", examined: 2, total: 5, next_offset: 2, exhausted: false });
  const p3 = projectView(ev, { kind: "page", collection: "rows", offset: 4, limit: 10 }, AUTH);
  assert.equal(p3.coverage.exhausted, true);
  assert.equal(p3.coverage.next_offset, null);
  assert.equal(projectView(ev, { kind: "summary" }, AUTH).normalized_result.collections.rows, 5);
  assert.throws(() => projectView(ev, { kind: "page", collection: "nope" }, AUTH), (e) => e.code === "invalid_request");
});

test("feature trace ranks files and attaches imports and boundaries", async () => {
  const dir = await makeApp(await tmp());
  const ev = await traceApplicationFeature(dir, ["Search"], AUTH);
  const files = ev.normalized_result.files;
  assert.equal(files[0].path, "main.js");
  const pre = files.find((f) => f.path === "preload.js");
  assert.ok(pre.boundaries.some((b) => b.kind === "context-bridge"));
  await assert.rejects(traceApplicationFeature(dir, [" "], AUTH), (e) => e.code === "invalid_request");
});
