import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI = path.join(ROOT, "workbench");
const HISTORY = path.join(ROOT, ".workbench");
const BASIS = new Set(["owned", "licensed", "authorized-research", "interoperability", "preservation", "education-sample"]);
const MAX_BODY = 16 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_HISTORY = 100;
const TIMEOUT_MS = 120_000;

export function validateTarget(input) {
  if (typeof input !== "string" || !input.trim() || input.includes("\0")) throw new Error("Enter a target path or URL.");
  const value = input.trim();
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password) throw new Error("URLs containing credentials are not accepted.");
    return { target: url.href, kind: "web" };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) throw new Error("Only HTTP(S) URLs or local filesystem paths are supported.");
  const target = path.resolve(value);
  if (target.startsWith("\\\\")) throw new Error("Network share targets are not supported by the local workbench.");
  return { target, kind: "local" };
}

export function createWorkbenchServer({ port = 0, root = ROOT, historyDir = path.join(root, ".workbench"), token = randomBytes(24).toString("hex"), timeoutMs = TIMEOUT_MS } = {}) {
  const runs = new Map();
  const prefix = `/r/${token}`;

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const expectedOrigin = `http://127.0.0.1:${server.address()?.port}`;
    if (origin && origin !== expectedOrigin) return send(res, 403, "Forbidden");
    const pathname = new URL(req.url, expectedOrigin).pathname;
    if (!pathname.startsWith(`${prefix}/`) && pathname !== prefix) return send(res, 404, "Not found");
    const route = pathname.slice(prefix.length) || "/";
    if (req.method === "GET" && route === "/") {
      const html = await readFile(path.join(UI, "index.html"), "utf8");
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (req.method === "GET" && ["/app.js", "/style.css"].includes(route)) {
      const content = await readFile(path.join(UI, route.slice(1)));
      return send(res, 200, content, route.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
    }
    if (req.method === "GET" && route === "/api/history") return listHistory(res, historyDir);
    if (req.method === "GET" && route.startsWith("/api/history/")) return getHistory(res, historyDir, route.slice("/api/history/".length));
    if (req.method === "POST" && route === "/api/analyze") {
      let data;
      try { data = await readJson(req); }
      catch (e) { return json(res, e.statusCode ?? 400, { error: e.message }); }
      return startAnalysis({ req, res, data, runs, root, historyDir, timeoutMs });
    }
    if (req.method === "POST" && route.startsWith("/api/cancel/")) {
      const id = route.slice("/api/cancel/".length);
      const run = runs.get(id);
      if (!run || run.done) return json(res, 404, { error: "Run is not active." });
      run.cancelled = true;
      run.child.kill();
      return json(res, 200, { cancelled: true });
    }
    return send(res, 404, "Not found");
  });
  return { server, token, prefix, listen: () => new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port))) };
}

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store" });
  res.end(body);
}
const json = (res, status, value) => send(res, status, JSON.stringify(value), "application/json; charset=utf-8");

async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) { const error = new Error("Request body exceeds 16 KiB."); error.statusCode = 413; throw error; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Request body must be valid JSON."); }
}

async function listHistory(res, historyDir) {
  await mkdir(historyDir, { recursive: true });
  const names = (await readdir(historyDir)).filter((name) => /^run_[0-9a-f-]+\.json$/.test(name)).sort().reverse().slice(0, MAX_HISTORY);
  const rows = [];
  for (const name of names) {
    try { const item = JSON.parse(await readFile(path.join(historyDir, name), "utf8")); rows.push({ id: item.id, target: item.target, kind: item.kind, basis: item.basis, created_at: item.created_at, status: item.status, evidence_id: item.evidence?.evidence_id ?? null }); }
    catch { /* Ignore corrupt records and retain the rest of the history. */ }
  }
  json(res, 200, { runs: rows });
}

async function getHistory(res, historyDir, id) {
  if (!/^run_[0-9a-f-]+$/.test(id)) return json(res, 400, { error: "Invalid history ID." });
  try { return json(res, 200, JSON.parse(await readFile(path.join(historyDir, `${id}.json`), "utf8"))); }
  catch { return json(res, 404, { error: "History record not found." }); }
}

async function startAnalysis({ req, res, data, runs, root, historyDir, timeoutMs }) {
  if ([...runs.values()].filter((run) => !run.done).length >= 2) return json(res, 429, { error: "Two analyses are already running. Wait for one to finish." });
  if (!data || typeof data !== "object" || Array.isArray(data)) return json(res, 400, { error: "Request must be a JSON object." });
  if (!BASIS.has(data.basis)) return json(res, 400, { error: "Choose a lawful basis before analysis." });
  let info;
  try { info = validateTarget(data.target); }
  catch (e) { return json(res, 400, { error: e.message }); }
  let command, targetKind = info.kind;
  if (info.kind === "web") command = "inspect-web-page";
  else {
    let s;
    try { s = await stat(info.target); }
    catch { return json(res, 400, { error: "Target path does not exist or cannot be read." }); }
    targetKind = s.isDirectory() ? "application-or-game-folder" : info.target.toLowerCase().endsWith(".asar") ? "asar" : "binary-artifact";
    command = s.isDirectory() || targetKind === "asar" ? "analyze-javascript-application" : "inspect-artifact";
  }

  const id = `run_${randomUUID()}`;
  const args = [path.join(root, "bin", "rea.mjs"), command, info.target, "--basis", data.basis];
  const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  const run = { id, child, done: false, cancelled: false };
  runs.set(id, run);
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "connection": "keep-alive", "x-rea-run-id": id, "x-content-type-options": "nosniff" });
  const event = (type, payload) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`); };
  event("progress", { message: `Starting ${command} for ${info.target}` });
  let stdout = "", stderr = "", outputBytes = 0, timedOut = false, overflow = false;
  const collect = (stream, channel) => stream.on("data", (chunk) => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT) { overflow = true; child.kill(); return; }
    const text = chunk.toString("utf8");
    if (channel === "stdout") stdout += text; else stderr += text;
    if (channel === "stdout") event("progress", { message: `Receiving Evidence (${outputBytes.toLocaleString()} bytes)` });
    else event("progress", { message: "Provider diagnostics", text: text.slice(0, 2000) });
  });
  collect(child.stdout, "stdout"); collect(child.stderr, "stderr");
  const timeout = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  req.on("aborted", () => { run.cancelled = true; child.kill(); });
  res.on("close", () => { if (!run.done) { run.cancelled = true; child.kill(); } });
  child.on("error", (error) => { stderr += error.message; });
  child.on("close", async (code, signal) => {
    clearTimeout(timeout);
    run.done = true;
    let evidence = null, status = "error", error = null;
    try {
      if (overflow) throw new Error("Analysis output exceeded the 8 MiB limit.");
      if (timedOut) throw new Error(`Analysis timed out after ${timeoutMs} ms.`);
      if (run.cancelled) throw new Error("Analysis cancelled.");
      if (code !== 0) throw new Error(stderr.trim() || `Analysis process exited with code ${code ?? signal}.`);
      evidence = JSON.parse(stdout);
      status = "complete";
    } catch (e) { error = e.message; }
    const record = { id, target: info.target, kind: targetKind, basis: data.basis, command, created_at: new Date().toISOString(), status, evidence, error, output_bytes: outputBytes };
    await mkdir(historyDir, { recursive: true });
    await writeFile(path.join(historyDir, `${id}.json`), JSON.stringify(record, null, 2), { flag: "wx" }).catch(() => {});
    event("done", record);
    res.end();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createWorkbenchServer();
  const port = await app.listen();
  const url = `http://127.0.0.1:${port}${app.prefix}/`;
  console.log(`REA Workbench listening at ${url}`);
  console.log(`Local session token: ${app.token}`);
  const openCommand = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const opener = spawn(openCommand, args, { stdio: "ignore", windowsHide: true, shell: false });
  opener.on("error", () => console.error(`Open this URL in your browser: ${url}`));
}
