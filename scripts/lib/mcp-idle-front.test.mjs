import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  IDLE_CACHE_DIR_ENV,
  MAX_IDLE_RELEASE_MS,
  defaultIdleCacheDirectory,
  parseIdleReleaseMs,
  runIdleFront,
} from "./mcp-idle-front.mjs";

// A minimal MCP stdio server. It records every start in START_LOG and lets a
// test steer it through tool arguments. Like REA, it rejects an initialize
// without a protocol version and a call made before any handshake.
const FAKE_BACKEND = `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.START_LOG, "start\\n");
let buffered = "";
let initialized = false;
let tools = [{ name: "echo", inputSchema: { type: "object" } }];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let newline;
  while ((newline = buffered.indexOf("\\n")) !== -1) {
    const message = JSON.parse(buffered.slice(0, newline));
    buffered = buffered.slice(newline + 1);
    if (message.id === undefined) continue;
    const reply = (result) => send({ id: message.id, result });
    const stateless = message.params?._meta?.["io.modelcontextprotocol/protocolVersion"] !== undefined;
    if (message.method === "initialize" && typeof message.params?.protocolVersion !== "string")
      send({ id: message.id, error: { code: -32602, message: "protocolVersion missing" } });
    else if (message.method === "server/discover")
      reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" } });
    else if (message.method !== "initialize" && !initialized && !stateless)
      send({ id: message.id, error: { code: -32600, message: "no handshake" } });
    else if (message.method === "initialize") {
      initialized = true;
      reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" } });
    } else if (message.method === "tools/list") reply({ tools });
    else if (message.method === "tools/call") {
      const { action, ms } = message.params.arguments ?? {};
      if (action === "crash") process.exit(3);
      if (action === "grow") {
        tools = [...tools, { name: "extra", inputSchema: { type: "object" } }];
        send({ method: "notifications/tools/list_changed" });
      }
      setTimeout(() => reply({ content: [{ type: "text", text: "pid " + process.pid }] }), ms ?? 0);
    } else send({ id: message.id, error: { code: -32601, message: "no " + message.method } });
  }
});
`;

let workspace;
let backendScript;

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), "rea-idle-front-"));
  backendScript = join(workspace, "fake-backend.mjs");
  await writeFile(backendScript, FAKE_BACKEND);
});

after(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** Drive one front session the way an MCP client does. */
const openSession = ({ idleReleaseMs = 60_000, name }) => {
  const startLog = join(workspace, `${name}.starts`);
  appendFileSync(startLog, "");
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = [];
  const waiting = new Map();
  const notifications = [];
  let buffered = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    buffered += chunk;
    let newline;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const message = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (message.id === undefined) notifications.push(message.method);
      else waiting.get(message.id)?.(message);
    }
  });
  const exited = runIdleFront({
    idleReleaseMs,
    backend: {
      command: process.execPath,
      args: [backendScript],
      env: { ...process.env, START_LOG: startLog, REA_TEST_SESSION: "shared" },
    },
    cacheDirectory: join(workspace, "cache"),
    input,
    output,
    writeStderr: (text) => stderr.push(text),
  });
  let nextId = 1;
  const request = (method, params = {}) => {
    const id = nextId++;
    const answered = new Promise((done) => waiting.set(id, done));
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return answered;
  };
  const initialize = async () => {
    const reply = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return reply;
  };
  // The stateless (2026-07-28) style Claude Code uses: a probe, then requests
  // that carry their own protocol facts.
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": { roots: {} },
  };
  const discover = () => request("server/discover", { _meta: meta });
  const statelessRequest = (method, params = {}) =>
    request(method, { ...params, _meta: meta });
  const starts = async () =>
    (await readFile(startLog, "utf8")).split("\n").filter(Boolean).length;
  const close = async () => {
    input.end();
    return exited;
  };
  return {
    request,
    initialize,
    discover,
    statelessRequest,
    starts,
    close,
    stderr,
    notifications,
  };
};

const callTool = (session, args) =>
  session.request("tools/call", { name: "echo", arguments: args });

test("parseIdleReleaseMs accepts whole milliseconds within the timer range", () => {
  assert.deepEqual(parseIdleReleaseMs(undefined), { enabled: false });
  assert.deepEqual(parseIdleReleaseMs("  "), { enabled: false });
  assert.deepEqual(parseIdleReleaseMs("0"), { enabled: false });
  assert.deepEqual(parseIdleReleaseMs(" 900000 "), {
    enabled: true,
    milliseconds: 900_000,
  });
  assert.deepEqual(parseIdleReleaseMs(String(MAX_IDLE_RELEASE_MS)), {
    enabled: true,
    milliseconds: MAX_IDLE_RELEASE_MS,
  });
  for (const raw of ["-1", "1.5", "0x10", "1e4", "5000ms", "007", "true"]) {
    const parsed = parseIdleReleaseMs(raw);
    assert.equal(parsed.enabled, false, raw);
    assert.match(parsed.warning, /REA_MCP_IDLE_RELEASE_MS/, raw);
  }
  // Node turns larger delays into 1 ms, which would release at once.
  assert.match(parseIdleReleaseMs("2147483648").warning, /largest/);
});

test("defaultIdleCacheDirectory stays in a per-user location", () => {
  assert.equal(
    defaultIdleCacheDirectory(
      { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" },
      "win32",
    ),
    join("C:\\Users\\a\\AppData\\Local", "rea", "mcp-idle-front"),
  );
  assert.equal(
    defaultIdleCacheDirectory({ HOME: "/home/a" }, "linux"),
    join("/home/a", ".cache", "rea", "mcp-idle-front"),
  );
  assert.equal(
    defaultIdleCacheDirectory({ HOME: "/Users/a" }, "darwin"),
    join("/Users/a", "Library", "Caches", "rea", "mcp-idle-front"),
  );
  assert.equal(
    defaultIdleCacheDirectory({ [IDLE_CACHE_DIR_ENV]: workspace }, "linux"),
    workspace,
  );
});

test("a later session lists from the cache and starts the backend only for a tool call", async () => {
  const first = openSession({ name: "cache-first" });
  assert.equal((await first.initialize()).result.serverInfo.name, "fake");
  assert.equal(
    (await first.request("tools/list")).result.tools[0].name,
    "echo",
  );
  assert.equal(await first.close(), 0);
  assert.equal(await first.starts(), 1);

  const second = openSession({ name: "cache-second" });
  assert.equal((await second.initialize()).result.serverInfo.name, "fake");
  assert.equal(
    (await second.request("tools/list")).result.tools[0].name,
    "echo",
  );
  assert.equal((await second.request("ping")).result !== undefined, true);
  assert.equal(await second.starts(), 0, "listing must not start a backend");
  assert.match((await callTool(second, {})).result.content[0].text, /^pid /);
  assert.equal(await second.starts(), 1);
  assert.equal(await second.close(), 0);
});

test("an idle backend is released and the next call starts a new one", async () => {
  const session = openSession({ name: "release", idleReleaseMs: 150 });
  await session.initialize();
  const firstPid = (await callTool(session, {})).result.content[0].text;
  await delay(400);
  assert.ok(
    session.stderr.some((line) => line.includes("released idle MCP backend")),
  );
  const secondPid = (await callTool(session, {})).result.content[0].text;
  assert.notEqual(secondPid, firstPid);
  assert.equal(await session.starts(), 2);
  await session.close();
});

test("a running tool call keeps the backend past the idle delay", async () => {
  const session = openSession({ name: "busy", idleReleaseMs: 100 });
  await session.initialize();
  const reply = await callTool(session, { ms: 500 });
  assert.match(reply.result.content[0].text, /^pid /);
  assert.equal(session.stderr.length, 0, "nothing may be released mid-call");
  await session.close();
});

test("a backend that dies mid-call answers the call with an error", async () => {
  const session = openSession({ name: "crash" });
  await session.initialize();
  const reply = await callTool(session, { action: "crash" });
  assert.match(reply.error.message, /REA backend stopped/);
  assert.ok(
    session.stderr.some((line) => line.includes("stopped unexpectedly")),
  );
  // The session survives; the next call gets a fresh backend.
  assert.match((await callTool(session, {})).result.content[0].text, /^pid /);
  await session.close();
});

test("a changed catalog is forwarded live and never replaces the cached baseline", async () => {
  const session = openSession({ name: "changed", idleReleaseMs: 150 });
  await session.initialize();
  await callTool(session, { action: "grow" });
  assert.ok(session.notifications.includes("notifications/tools/list_changed"));
  const grown = await session.request("tools/list");
  assert.equal(grown.result.tools.length, 2);
  await delay(400);
  // After release the client is told to list again and gets the baseline.
  const changedNotices = session.notifications.filter(
    (method) => method === "notifications/tools/list_changed",
  );
  assert.equal(changedNotices.length, 2);
  assert.equal((await session.request("tools/list")).result.tools.length, 1);
  await session.close();
});

test("a stateless client is served from the cache and calls without a handshake", async () => {
  const first = openSession({ name: "stateless-first" });
  assert.equal((await first.discover()).result.serverInfo.name, "fake");
  assert.equal(
    (await first.statelessRequest("tools/list")).result.tools.length,
    1,
  );
  await first.close();
  assert.equal(await first.starts(), 1);

  const second = openSession({ name: "stateless-second" });
  assert.equal((await second.discover()).result.serverInfo.name, "fake");
  assert.equal(
    (await second.statelessRequest("tools/list")).result.tools.length,
    1,
  );
  assert.equal(
    await second.starts(),
    0,
    "the probe and listing must not start a backend",
  );
  const call = await second.statelessRequest("tools/call", {
    name: "echo",
    arguments: {},
  });
  assert.match(call.result.content[0].text, /^pid /);
  await second.close();
});

test("a client that probes and then initializes gets a real handshake", async () => {
  const session = openSession({ name: "probe-then-initialize" });
  await session.discover();
  assert.equal((await session.initialize()).result.serverInfo.name, "fake");
  assert.match((await callTool(session, {})).result.content[0].text, /^pid /);
  await session.close();
});
