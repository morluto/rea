import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import {
  setImmediate as turn,
  setTimeout as delay,
} from "node:timers/promises";

import {
  IDLE_CACHE_DIR_ENV,
  MAX_IDLE_RELEASE_MS,
  defaultIdleCacheDirectory,
  parseIdleReleaseMs,
} from "./mcp-idle-catalog.mjs";
import { runIdleFront } from "./mcp-idle-front.mjs";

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

const openSession = ({ idleReleaseMs = 60_000, name, cache = "cache" }) => {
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
    cacheDirectory: join(workspace, cache),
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
  const initialize = async (protocolVersion = "2025-06-18") => {
    const reply = await request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return reply;
  };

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

  assert.match(parseIdleReleaseMs("2147483648").warning, /largest/);
});

test("defaultIdleCacheDirectory stays in a per-user location", () => {
  assert.equal(
    defaultIdleCacheDirectory({ LOCALAPPDATA: workspace }, "win32"),
    join(workspace, "rea", "mcp-idle-front"),
  );
  assert.equal(
    defaultIdleCacheDirectory({ HOME: workspace }, "linux"),
    join(workspace, ".cache", "rea", "mcp-idle-front"),
  );
  assert.equal(
    defaultIdleCacheDirectory({ HOME: workspace }, "darwin"),
    join(workspace, "Library", "Caches", "rea", "mcp-idle-front"),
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

test("a discovery probe does not select the cached initialization version", async () => {
  for (const protocolVersion of ["2025-11-25", "2025-06-18"]) {
    const session = openSession({ name: "version-" + protocolVersion });
    try {
      await session.discover();
      assert.equal(
        (await session.initialize(protocolVersion)).result.protocolVersion,
        protocolVersion,
      );
    } finally {
      await session.close();
    }
  }
});

const settle = async () => {
  await turn();
  await turn();
};
const wire = (frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";

const controlled = (t, stuck = false) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const input = new PassThrough();
  const output = new PassThrough();
  const children = [];
  const replies = [];
  const errors = [];
  output.setEncoding("utf8");
  output.on("data", (line) => replies.push(JSON.parse(line)));
  const spawn = () => {
    const child = new EventEmitter();
    children.push(child);
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => false;
    child.once("exit", () => {
      child.exitCode = 0;
    });
    child.finish = () => {
      if (child.exitCode === undefined) child.emit("exit", 0, null);
      child.stdout.end();
      child.emit("close", 0, null);
    };
    child.requests = [];
    child.stdin.on("data", (chunk) =>
      child.requests.push(JSON.parse(chunk.toString())),
    );
    child.stdin.on("finish", () => {
      if (!stuck) child.finish();
    });
    return child;
  };
  const done = runIdleFront({
    input,
    output,
    spawn,
    backend: { command: "fixture", args: [], env: {} },
    cacheDirectory: join(workspace, t.name),
    idleReleaseMs: 50,
    writeStderr: (text) => errors.push(text),
  });
  const send = async (id, method = "tools/call", params = {}) => {
    input.write(wire({ id, method, params }));
    await settle();
  };
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  t.after(async () => {
    input.end();
    await settle();
    if (stuck) {
      for (const child of children) {
        if (!child.stdout.writableEnded) child.finish();
        await settle();
      }
    }
    await done;
  });
  return { send, advance, children, replies, errors, input, output, done };
};

test("each direction releases its cancelled ID without releasing an unrelated call", async (t) => {
  const { send, advance, children } = controlled(t);
  await send(1);
  await send(2);
  const child = children[0];
  child.stdout.write(wire({ id: 1, method: "roots/list" }));
  await send(undefined, "notifications/cancelled", { requestId: 1 });
  assert.equal(child.requests.at(-1).method, "notifications/cancelled");
  await advance(100);
  assert.equal(child.stdin.writableEnded, false);
  child.stdout.write(wire({ id: 2, result: {} }));
  await advance(100);
  assert.equal(child.stdin.writableEnded, false);
  child.stdout.write(
    wire({ method: "notifications/cancelled", params: { requestId: 1 } }),
  );
  await advance(100);
  assert.equal(child.stdin.writableEnded, true);
  await send(3);
  assert.equal(children.length, 2);
});

test("drains the last reply before failing unanswered calls", async (t) => {
  const { send, children, replies } = controlled(t);
  await send(1);
  await send(2);
  const child = children[0];
  child.emit("exit", 0, null);
  child.stdout.write(wire({ id: 1, result: {} }));
  child.finish();
  await settle();
  assert.deepEqual(
    replies.map(({ id }) => id),
    [1, 2],
  );
  assert.deepEqual(replies[0].result, {});
  assert.match(replies[1].error.message, /stopped/);
});

test("a failed stop refuses more work until the child actually closes", async (t) => {
  const { send, advance, children, replies, errors } = controlled(t, true);
  await send(1);
  const child = children[0];
  child.stdout.write(wire({ id: 1, result: {} }));
  await advance(51);
  assert(child.stdin.writableEnded);
  await send(2);
  await advance(35_001);
  assert.equal(children.length, 1);
  assert.equal(replies[1]?.id, 2);
  assert.match(replies[1].error.message, /still cleaning up/);
  assert(errors.some((message) => message.includes("did not accept")));
  assert(!errors.some((message) => message.includes("released idle")));
  child.finish();
  await send(3);
  assert.equal(children.length, 2);
  assert.equal(children[1].requests[0].id, 3);
});

test("a failed reader reports pending work and retires only that child", async (t) => {
  const { send, children, replies } = controlled(t);
  await send("slow");
  children[0].stdout.destroy(new Error("read failed"));
  await settle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, "slow");
  assert.match(replies[0].error.message, /read failed/);
  assert(children[0].stdin.writableEnded);
  await send("later");
  assert.equal(children.length, 2);
});

test("does not start work cancelled before forwarding", async (t) => {
  const { send, children, replies } = controlled(t);
  await Promise.all([
    send(5),
    send(undefined, "notifications/cancelled", { requestId: 5 }),
  ]);
  assert.equal(children.length, 0);
  assert.deepEqual(replies, []);
  await send(6);
  assert.deepEqual(
    children[0].requests.map((request) => request.id),
    [6],
  );
});
test("cancelling an unsent call cannot start another backend after shutdown", async (t) => {
  const { send, advance, children, replies } = controlled(t, true);
  await send(1);
  const child = children[0];
  child.stdout.write(wire({ id: 1, result: {} }));
  await advance(55);
  await send(2);
  await send(undefined, "notifications/cancelled", { requestId: 2 });
  child.finish();
  await settle();
  assert.equal(children.length, 1);
  assert.deepEqual(
    replies.map((r) => r.id),
    [1],
  );
  await send(3);
  assert.deepEqual(
    children[1].requests.map((request) => request.id),
    [3],
  );
});
test("invalid stored handshake and listing shapes restart discovery", async () => {
  const cache = "damaged";
  const first = openSession({ name: "seed", cache });
  try {
    await first.initialize();
    await first.request("tools/list");
  } finally {
    await first.close();
  }
  const dir = join(workspace, cache);
  const [file] = await readdir(dir);
  const path = join(dir, file);
  const saved = JSON.parse(await readFile(path, "utf8"));
  for (const [i, invalid] of [
    { initialize: null },
    { lists: null },
    { lists: { "tools/list {}": false } },
  ].entries()) {
    await writeFile(path, JSON.stringify({ ...saved, ...invalid }));
    const next = openSession({ name: "damaged-" + i, cache });
    try {
      assert.equal((await next.initialize()).result.serverInfo.name, "fake");
      assert.equal(
        (await next.request("tools/list")).result.tools[0].name,
        "echo",
      );
      assert.equal(await next.starts(), 1);
    } finally {
      await next.close();
    }
  }
});

test("keeps a restarted runtime while it checks a cached listing", async (t) => {
  const { send, advance, children, replies } = controlled(t);
  const response = (child, request, result = {}) =>
    child.stdout.write(wire({ id: request.id, result }));
  const init = { protocolVersion: "2025-06-18", capabilities: {} };
  await send(1, "initialize", init);
  const seed = children[0];
  response(seed, seed.requests[0], init);
  await settle();
  await send(2, "tools/list");
  response(seed, { id: 2 }, { tools: [] });
  await advance(60);
  assert.equal(seed.stdin.writableEnded, true);
  await send(3, "tools/list");
  assert.deepEqual(replies.at(-1), {
    jsonrpc: "2.0",
    id: 3,
    result: { tools: [] },
  });
  assert.equal(children.length, 1);
  await send(4);
  const next = children[1];
  response(next, next.requests[0], init);
  await settle();
  const check = next.requests.find((r) => r.method === "tools/list");
  assert(check);
  response(next, { id: 4 });
  await advance(80);
  assert.equal(next.stdin.writableEnded, false);
  response(next, check, { tools: [{ name: "new" }] });
  await settle();
  assert.equal(replies.at(-1).method, "notifications/tools/list_changed");
  await advance(60);
  assert.equal(next.stdin.writableEnded, true);
});

test("local replies follow the request revision without starting a worker", async (t) => {
  const { send, children, replies } = controlled(t);
  const modern = {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
  };
  const legacy = {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" },
  };
  for (const params of [modern, legacy, {}]) {
    await send(1, "ping", params);
    await send(2, "logging/setLevel", { ...params, level: "info" });
  }
  const complete = { resultType: "complete" };
  assert.deepEqual(
    replies.map((r) => r.result),
    [complete, complete, {}, {}, {}, {}],
  );
  assert.equal(children.length, 0);
});

for (const failure of [
  "output close",
  "output failure",
  "input failure",
  "input close",
]) {
  test(`a pending restart drops queued work on ${failure}`, async (t) => {
    const { send, advance, children, replies, input, output, done } =
      controlled(t, true);
    const init = {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-" + failure, version: "1" },
    };
    const respond = (child) =>
      child.stdout.write(wire({ id: child.requests[0].id, result: init }));
    await send(1, "initialize", init);
    const first = children[0];
    respond(first);
    await settle();
    await advance(60);
    assert(first.stdin.writableEnded);
    first.finish();
    await settle();
    await send(2);
    await send(3);
    const second = children[1];
    assert.deepEqual(
      second.requests.map((q) => q.method),
      ["initialize"],
    );
    const error = new Error("front test failure");
    if (failure === "output close") output.destroy();
    if (failure === "output failure") output.destroy(error);
    if (failure === "input failure") input.destroy(error);
    if (failure === "input close") input.destroy();
    await settle();
    const draining = second.stdin.writableEnded;
    respond(second);
    await settle();
    assert.deepEqual(
      second.requests.map((q) => q.method),
      ["initialize"],
    );
    assert(draining);
    assert.equal(children.length, 2);
    assert.deepEqual(
      replies.map((r) => r.id),
      [1],
    );
    second.finish();
    assert.equal(await done, failure.endsWith("failure") ? 1 : 0);
  });
}

test("local replies after discovery default to the session revision", async (t) => {
  const { send, advance, children, replies } = controlled(t);
  const version = "io.modelcontextprotocol/protocolVersion";
  const modern = "2026-07-28";
  await send(1, "server/discover", { _meta: { [version]: modern } });
  const first = children[0];
  first.stdout.write(
    wire({
      id: 1,
      result: { resultType: "complete", supportedVersions: [modern] },
    }),
  );
  await settle();
  await advance(60);
  assert(first.stdin.writableEnded);
  await send(2, "ping");
  await send(3, "logging/setLevel", {
    level: "info",
    _meta: { [version]: "2025-11-25" },
  });
  assert.deepEqual(
    replies.slice(1).map((r) => r.result),
    [{ resultType: "complete" }, {}],
  );
  assert.equal(children.length, 1);
});

test("disconnect during initialization owns the cleanup deadline", async (t) => {
  const { send, advance, children, replies, errors, output, done } = controlled(
    t,
    true,
  );
  await send(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
  });
  const child = children[0];
  output.destroy();
  await settle();
  assert(child.stdin.writableEnded);
  await advance(35_001);
  assert.equal(await done, 1);
  assert.deepEqual(
    child.requests.map((r) => r.method),
    ["initialize"],
  );
  assert.deepEqual(replies, []);
  assert.equal(
    errors.filter((s) => s.includes("cleanup did not finish")).length,
    1,
  );
  assert.equal(errors.filter((s) => s.includes("did not accept")).length, 1);
});

test("a failed handshake retires the worker before the next call", async (t) => {
  const { send, children, replies } = controlled(t, true);
  await send(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
  });
  const refused = children[0];
  refused.stdout.write(
    wire({
      id: refused.requests[0].id,
      error: { code: -32603, message: "unavailable" },
    }),
  );
  await settle();
  assert.match(replies[0].error.message, /unavailable/);
  await send(2);
  assert.deepEqual(
    refused.requests.map((q) => q.method),
    ["initialize"],
  );
  assert(refused.stdin.writableEnded);
  assert.equal(children.length, 1);
  refused.finish();
  await settle();
  const second = children[1];
  assert.deepEqual(
    second.requests.map((q) => q.method),
    ["initialize"],
  );
  second.stdout.write(
    wire({
      id: second.requests[0].id,
      result: { protocolVersion: "2025-06-18" },
    }),
  );
  await settle();
  assert.equal(second.requests.at(-1).id, 2);
  second.stdout.write(wire({ id: 2, result: {} }));
  await settle();
  assert.deepEqual(replies.at(-1), { jsonrpc: "2.0", id: 2, result: {} });
});

test("stdin EOF drains forwarded replies before closing the client", async (t) => {
  const { send, children, input, replies, done } = controlled(t, true);
  await send(1);
  await send(2);
  const child = children[0];
  input.end();
  await settle();
  assert(child.stdin.writableEnded);
  child.stdout.write(wire({ id: 2, result: { value: "last" } }));
  child.finish();
  assert.equal(await done, 0);
  assert.deepEqual(
    replies.map((r) => r.id),
    [2, 1],
  );
  assert.deepEqual(replies[0].result, { value: "last" });
  assert.match(replies[1].error.message, /stopped/);
});

test("stdin EOF forwards complete calls waiting for initialization", async (t) => {
  const { children, input, replies, done } = controlled(t, true);
  const init = { protocolVersion: "2025-06-18", capabilities: {} };
  input.end(
    wire({ id: 1, method: "initialize", params: init }) +
      wire({ id: 2, method: "tools/call", params: {} }),
  );
  await settle();
  const child = children[0];
  assert.equal(children.length, 1);
  assert.equal(child.stdin.writableEnded, false);
  child.stdout.write(wire({ id: child.requests[0].id, result: init }));
  await settle();
  assert.deepEqual(
    child.requests.map((r) => r.method),
    ["initialize", "notifications/initialized", "tools/call"],
  );
  assert(child.stdin.writableEnded);
  child.stdout.write(wire({ id: 2, result: { value: "reply" } }));
  child.finish();
  assert.equal(await done, 0);
  assert.deepEqual(
    replies.map((r) => r.id),
    [1, 2],
  );
  assert.deepEqual(replies[1].result, { value: "reply" });
});

test("an output failure interrupts an EOF drain", async (t) => {
  const { send, children, input, output, done, replies, errors } = controlled(
    t,
    true,
  );
  await send(1);
  input.end();
  await settle();
  const child = children[0];
  assert(child.stdin.writableEnded);
  output.destroy(new Error("reply channel lost"));
  await settle();
  child.stdout.write(wire({ id: 1, result: {} }));
  child.finish();
  assert.equal(await done, 1);
  assert.deepEqual(replies, []);
  assert.equal(
    errors.filter((s) => s.includes("reply channel lost")).length,
    1,
  );
});

test("an input pipe ending with a tool call keeps the worker reply", async () => {
  const session = openSession({ name: "eof-tool" });
  const called = session.statelessRequest("tools/call", {
    name: "echo",
    arguments: { ms: 10 },
  });
  assert.equal(await session.close(), 0);
  const reply = await Promise.race([called, turn()]);
  assert.match(reply?.result?.content[0].text ?? "", /^pid /);
});

test("a stalled EOF drain reports the outstanding call only once", async (t) => {
  const { send, input, advance, children, errors, replies, done } = controlled(
    t,
    true,
  );
  await send(1);
  const child = children[0];
  input.end();
  await settle();
  assert(child.stdin.writableEnded);
  await advance(35_001);
  assert.equal(await done, 1);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 1);
  assert.match(replies[0].error.message, /timed out/);
  child.stdout.write(wire({ id: 1, result: {} }));
  child.finish();
  await settle();
  assert.equal(replies.length, 1);
  assert.equal(
    errors.filter((s) => s.includes("cleanup did not finish")).length,
    1,
  );
});
