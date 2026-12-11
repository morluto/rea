import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createWorkbenchServer, validateTarget } from "../workbench/server.mjs";

test("workbench target validation accepts local paths and public-form HTTP URLs only", () => {
  assert.deepEqual(validateTarget("https://example.org/app"), { target: "https://example.org/app", kind: "web" });
  const local = validateTarget("samples/electron");
  assert.equal(local.kind, "local");
  assert.ok(path.isAbsolute(local.target));
  for (const value of ["", "  ", "javascript:alert(1)", "https://user:pass@example.org", "bad\0path"]) assert.throws(() => validateTarget(value));
});

test("workbench binds to loopback, requires a session token, and gates analysis on basis", async (t) => {
  const historyDir = await mkdtemp(path.join(os.tmpdir(), "rea-workbench-history-"));
  const app = createWorkbenchServer({ historyDir, root: process.cwd(), token: "test-session-token" });
  const port = await app.listen();
  t.after(async () => { await new Promise((resolve) => app.server.close(resolve)); await rm(historyDir, { recursive: true, force: true }); });
  assert.equal(app.server.address().address, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/history`)).status, 404);
  assert.equal((await fetch(`${base}${app.prefix}/`)).status, 200);
  const missingBasis = await fetch(`${base}${app.prefix}/api/analyze`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: path.join(process.cwd(), "samples", "electron") }) });
  assert.equal(missingBasis.status, 400);
  assert.match((await missingBasis.json()).error, /lawful basis/i);
});

test("workbench streams an analysis, stores history, and returns real Evidence", async (t) => {
  const historyDir = await mkdtemp(path.join(os.tmpdir(), "rea-workbench-history-"));
  const app = createWorkbenchServer({ historyDir, root: process.cwd(), token: "test-stream-token" });
  const port = await app.listen();
  t.after(async () => { await new Promise((resolve) => app.server.close(resolve)); await rm(historyDir, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${port}${app.prefix}/api/analyze`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ target: path.join(process.cwd(), "samples", "electron"), basis: "education-sample" }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  const progressFrames = text.split("\n\n").filter((frame) => frame.startsWith("event: progress"));
  assert.ok(progressFrames.length > 0);
  assert.ok(progressFrames.every((frame) => !frame.includes('"normalized_result"')));
  const frames = text.split("\n\n").map((frame) => ({ type: /^event: (.+)$/m.exec(frame)?.[1], data: /^data: (.+)$/m.exec(frame)?.[1] })).filter((frame) => frame.type === "done");
  assert.equal(frames.length, 1);
  const record = JSON.parse(frames[0].data);
  assert.equal(record.status, "complete");
  assert.equal(record.evidence.operation, "analyze_javascript_application");
  assert.ok(record.evidence.evidence_id);
  const history = await (await fetch(`http://127.0.0.1:${port}${app.prefix}/api/history`)).json();
  assert.equal(history.runs.length, 1);
  assert.equal(history.runs[0].id, record.id);
  const reopened = await (await fetch(`http://127.0.0.1:${port}${app.prefix}/api/history/${record.id}`)).json();
  assert.equal(reopened.evidence.digest, record.evidence.digest);
});
