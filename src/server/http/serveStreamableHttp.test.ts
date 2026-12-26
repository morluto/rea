import { once } from "node:events";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Agent, request as httpRequest } from "node:http";
import { connect as connectTcp, createServer, type Socket } from "node:net";
import pino from "pino";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  expectForeignHostRefused,
  rawHttpRequest,
} from "../../../tests/support/http/rawRequest.js";
import {
  phaseArrival,
  phaseGate,
} from "../../../tests/support/lifecycleHarness.js";
import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import {
  hostHeaderAllowlist,
  McpSessionSlot,
  serveStreamableHttp,
  type StreamableHttpServer,
} from "./serveStreamableHttp.js";
import { StreamableHttpListenError } from "./streamableHttpListenError.js";
import { mcpAllowedHostsTextSchema } from "../../config/mcpHttpEndpoint.js";
import { classifyCliEntrypoint } from "../../cliBuiltinArguments.js";
import { validateMcpHttpCommand } from "../../main/mcpHttpArguments.js";
import { RequestTrackingMcpServer } from "../RequestTrackingMcpServer.js";
import { testWaitDeadline, waitFor } from "../../../tests/support/testWait.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import {
  CallerAbort,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import { EvidenceMcpServer } from "../EvidenceMcpServer.js";
import { createToolResultDelivery } from "../toolResult.js";
import { ok } from "../../domain/result.js";

const servers: StreamableHttpServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const createEchoServer = (onShutdown: () => void): RequestTrackingMcpServer => {
  const server = new RequestTrackingMcpServer({
    name: "echo-fixture",
    version: "1",
  });
  server.registerTool(
    "echo",
    { description: "Echo text", inputSchema: z.object({ text: z.string() }) },
    ({ text }) => ({ content: [{ type: "text", text }] }),
  );
  server.server.onclose = onShutdown;
  return server;
};

const start = async (
  overrides: Partial<Parameters<typeof serveStreamableHttp>[0]> = {},
) => {
  const logs: string[] = [];
  const logger = pino({ level: "debug" }, { write: (line) => logs.push(line) });
  let factoryCalls = 0;
  let shutdownHooks = 0;
  const served = await serveStreamableHttp({
    host: "127.0.0.1",
    port: 0,
    createMcpServer: () => {
      factoryCalls += 1;
      return createEchoServer(() => {
        shutdownHooks += 1;
      });
    },
    logger,
    ...overrides,
  });
  servers.push(served);
  return {
    served,
    messages: () =>
      logs.map((line) => (JSON.parse(line) as { msg: string }).msg),
    entries: () =>
      logs.map((line) => JSON.parse(line) as Record<string, unknown>),
    factoryCalls: () => factoryCalls,
    shutdownHooks: () => shutdownHooks,
  };
};

const connect = async (url: string) => {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: "streamable-http-adapter", version: "1" });
  await client.connect(transport);
  return { transport, client };
};

const listenEphemeral = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once("listening", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() =>
        port > 0 ? resolve(port) : reject(new Error("no port")),
      );
    });
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1");
  });

const echo = async (client: Client, text: string): Promise<unknown> => {
  const result = await client.callTool({ name: "echo", arguments: { text } });
  return result.content;
};

const keepAliveRequest = (
  agent: Agent,
  url: URL,
  options: {
    readonly method: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  socket: Socket;
}> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: options.method, headers: { ...options.headers }, agent },
      (response) => {
        const socket = response.socket;
        response.resume();
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            socket,
          }),
        );
        response.once("error", reject);
      },
    );
    request.once("error", reject);
    request.end(options.body);
  });

const waitForSocketClose = async (socket: Socket) => {
  if (!socket.destroyed)
    await once(socket, "close", {
      signal: AbortSignal.timeout(testWaitDeadline()),
    });
};

const initializeRequest = (): Request =>
  new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "racing-client", version: "1" },
      },
    }),
  });

const sessionPost = (sessionId: string, body: unknown): Request =>
  new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify(body),
  });

const echoCall = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "echo", arguments: { text: "kept" } },
};

const initializationResult = async (response: Response): Promise<unknown> => {
  const body = await response.text();
  const results = body.split(/\r?\n/u).flatMap((line) => {
    if (!line.startsWith("data: ")) return [];
    const payload = line.slice("data: ".length);
    if (payload.length === 0) return [];
    const message = JSON.parse(payload) as { result?: unknown };
    return message.result === undefined ? [] : [message.result];
  });
  expect(results).toHaveLength(1);
  return results[0];
};

const completedInitialization = {
  protocolVersion: "2025-11-25",
  serverInfo: { name: "echo-fixture", version: "1" },
};

it("closes a bound listener without announcing it when startup aborts during factory creation", async () => {
  const controller = new AbortController();
  const reason = new Error("startup cancelled");
  const lines: string[] = [];
  const closed = vi.fn();
  await expect(
    serveStreamableHttp({
      host: "127.0.0.1",
      port: 0,
      signal: controller.signal,
      createMcpServer: () => {
        controller.abort(reason);
        return createEchoServer(closed);
      },
      logger: pino({}, { write: (line) => lines.push(line) }),
    }),
  ).rejects.toBe(reason);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(lines.join("")).not.toContain("MCP transport listening");
});

it("announces the bound URL and serves one session at a time on one live instance", async () => {
  const { served, entries, messages, factoryCalls, shutdownHooks } =
    await start();
  expect(new URL(served.url).pathname).toBe("/mcp");
  expect(entries()).toContainEqual(
    expect.objectContaining({
      transport: "streamable-http",
      url: served.url,
      msg: "MCP transport listening",
    }),
  );
  const first = await connect(served.url);
  const sessionId = first.transport.sessionId;
  expect(sessionId).toEqual(expect.any(String));
  await expect(echo(first.client, "hi")).resolves.toEqual([
    { type: "text", text: "hi" },
  ]);
  const second = await connect(served.url);
  expect(second.transport.sessionId).toEqual(expect.any(String));
  expect(second.transport.sessionId).not.toBe(sessionId);
  await expect(echo(first.client, "stale")).rejects.toThrow(
    "Session not found",
  );
  await expect(echo(second.client, "live")).resolves.toEqual([
    { type: "text", text: "live" },
  ]);
  await first.client.close();
  await second.transport.terminateSession();
  expect(second.transport.sessionId).toBeUndefined();
  await second.client.close();
  const third = await connect(served.url);
  await expect(echo(third.client, "again")).resolves.toEqual([
    { type: "text", text: "again" },
  ]);
  expect(factoryCalls()).toBe(1);
  expect(shutdownHooks()).toBe(0);
  expect(
    messages().filter((msg) => msg === "MCP HTTP session opened"),
  ).toHaveLength(3);
  expect(messages()).toContain("MCP HTTP session replaced by a new client");
  await served.close();
  expect(shutdownHooks()).toBe(1);
  await third.client.close();
});

it("keeps the instance's shutdown hook when two initialize requests race to replace an open session", async () => {
  let shutdownHooks = 0;
  const slot = new McpSessionSlot(
    createEchoServer(() => {
      shutdownHooks += 1;
    }),
    undefined,
  );
  const opened = await slot.handle(initializeRequest());
  expect(opened.status).toBe(200);
  await expect(initializationResult(opened)).resolves.toMatchObject(
    completedInitialization,
  );
  const raced = await Promise.all([
    slot.handle(initializeRequest()),
    slot.handle(initializeRequest()),
  ]);
  expect(raced.map((response) => response.status)).toEqual([200, 200]);
  const ids = raced.map((response) => response.headers.get("mcp-session-id"));
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toEqual(expect.any(String));
  expect(ids[0]).not.toBe(ids[1]);
  for (const response of raced) {
    await expect(initializationResult(response)).resolves.toMatchObject(
      completedInitialization,
    );
  }
  expect(shutdownHooks).toBe(0);
  await slot.close();
  expect(shutdownHooks).toBe(1);
});

it("refuses a session id that is not live and does not arm a transport", async () => {
  let connections = 0;
  const server = createEchoServer(() => undefined);
  const connectServer = server.connect.bind(server);
  const admitted = phaseGate();
  server.connect = async (transport) => {
    connections += 1;
    await admitted.hold();
    await connectServer(transport);
  };
  const slot = new McpSessionSlot(server, undefined);
  let arming: Promise<Response> | undefined;
  try {
    const absent = await slot.handle(sessionPost("missing-session", echoCall));
    expect(absent.status).toBe(404);
    await expect(absent.json()).resolves.toMatchObject({
      error: { message: "Session not found" },
    });
    expect(connections).toBe(0);

    arming = slot.handle(initializeRequest());
    await admitted.reached(arming, "transport connect");
    const during = await slot.handle(sessionPost("missing-session", echoCall));
    expect(during.status).toBe(404);
    await expect(during.json()).resolves.toMatchObject({
      error: { message: "Session not found" },
    });
    expect(connections).toBe(1);
    admitted.release();
    const opened = await arming;
    expect(opened.status).toBe(200);
    const sessionId = opened.headers.get("mcp-session-id");
    expect(sessionId).toEqual(expect.any(String));

    const wrong = await slot.handle(sessionPost("other-session", echoCall));
    expect(wrong.status).toBe(404);
    expect(connections).toBe(1);

    const live = await slot.handle(sessionPost(sessionId ?? "", echoCall));
    expect(live.status).toBe(200);
    expect(await live.text()).toContain('"text":"kept"');
    expect(connections).toBe(1);
  } finally {
    admitted.release();
    await arming?.catch(() => undefined);
    await slot.close();
  }
});

it("refuses an unknown session id without waiting for a session drain", async () => {
  const drainHold = phaseGate();
  const server = createEchoServer(() => undefined);
  const drain = server.drainRequests.bind(server);
  server.drainRequests = async (timeoutMs) => {
    await drainHold.hold();
    return drain(timeoutMs);
  };
  const slot = new McpSessionSlot(server, undefined);
  let replacement: Promise<Response> | undefined;
  let matching: Promise<Response> | undefined;
  try {
    const opened = await slot.handle(initializeRequest());
    const sessionId = opened.headers.get("mcp-session-id");
    expect(sessionId).toEqual(expect.any(String));
    await expect(initializationResult(opened)).resolves.toMatchObject(
      completedInitialization,
    );
    let replaced = false;
    replacement = slot.handle(initializeRequest()).then((response) => {
      replaced = true;
      return response;
    });
    await drainHold.reached(replacement, "session drain");
    const stale = await slot.handle(sessionPost("missing-session", echoCall));
    expect(stale.status).toBe(404);
    await expect(stale.json()).resolves.toMatchObject({
      error: { message: "Session not found" },
    });
    expect(replaced).toBe(false);
    let matched = false;
    matching = slot
      .handle(sessionPost(sessionId ?? "", echoCall))
      .then((response) => {
        matched = true;
        return response;
      });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(matched).toBe(false);
    drainHold.release();
    expect((await matching).status).toBe(404);
    const replacedResponse = await replacement;
    expect(replacedResponse.status).toBe(200);
    await expect(initializationResult(replacedResponse)).resolves.toMatchObject(
      completedInitialization,
    );
    expect(replaced).toBe(true);
  } finally {
    drainHold.release();
    await Promise.allSettled([replacement, matching]);
    await slot.close();
  }
});

it("serves plain routes beside the MCP endpoint and answers unknown paths with 404", async () => {
  const { served } = await start({
    routes: [
      {
        method: "GET",
        path: "/.well-known/probe",
        handle: () => Response.json({ probe: true }),
      },
    ],
  });
  const probe = await fetch(new URL("/.well-known/probe", served.url));
  await expect(probe.json()).resolves.toEqual({ probe: true });
  const missing = await fetch(new URL("/missing", served.url));
  expect(missing.status).toBe(404);
  await expect(missing.json()).resolves.toMatchObject({
    error: { code: -32601 },
  });
  const wrongMethod = await fetch(new URL("/.well-known/probe", served.url), {
    method: "POST",
    body: "{}",
  });
  expect(wrongMethod.status).toBe(404);
});

it("refuses foreign Host headers on a loopback bind and frees the port on close", async () => {
  const { served } = await start();
  const url = new URL(served.url);
  await expectForeignHostRefused(url);
  await served.close();
  await served.close();
  await expect(rawHttpRequest(url)).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});

it("refuses a non-loopback bind without an operator host allowlist as a typed listen error and frees the port", async () => {
  const port = await listenEphemeral();
  const refused = start({ host: "0.0.0.0", port });
  await expect(refused).rejects.toBeInstanceOf(StreamableHttpListenError);
  await expect(refused).rejects.toThrow(/MCP_ALLOWED_HOSTS/u);
  const rebind = start({ host: "127.0.0.1", port });
  await expect(rebind).resolves.toMatchObject({
    served: { close: expect.any(Function) },
  });
});

it.each([
  ["REA.LAN", "rea.lan"],
  ["rea.lan.", "rea.lan."],
  ["bücher.example", "xn--bcher-kva.example"],
  ["127.0.0.1", "127.0.0.1"],
  ["::1", "[::1]"],
  ["0:0:0:0:0:0:0:1", "[::1]"],
  ["[0:0:0:0:0:0:0:1]", "[::1]"],
])("preserves declared hostname %j as %j", async (name, normalized) => {
  const { served } = await start({
    host: "0.0.0.0",
    allowedHosts: mcpAllowedHostsTextSchema.parse(name),
    routes: [
      {
        method: "GET",
        path: "/probe",
        handle: () => Response.json({ allowed: true }),
      },
    ],
  });
  const url = new URL(served.url);
  url.hostname = "127.0.0.1";
  url.pathname = "/probe";
  const response = await rawHttpRequest(url, {
    headers: {
      host: `${normalized}:${url.port}`,
      origin: `http://${normalized}:${url.port}`,
    },
  });
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toEqual({ allowed: true });
});

it("serves every declared repeated host while refusing undeclared hosts and origins", async () => {
  const entry = classifyCliEntrypoint(
    [
      "mcp",
      "--http",
      "--allowed-hosts",
      "a.example",
      "--allowed-hosts=b.example",
    ],
    {},
  );
  if (entry.kind !== "mcp-http") throw new Error("Expected an MCP HTTP entry");
  const parsed = validateMcpHttpCommand(entry.command);
  if (!parsed.ok || parsed.allowedHosts === undefined)
    throw new Error("Expected valid repeated host lists");
  const { served } = await start({
    host: "0.0.0.0",
    allowedHosts: parsed.allowedHosts,
    routes: [
      {
        method: "GET",
        path: "/probe",
        handle: () => Response.json({ allowed: true }),
      },
    ],
  });
  const url = new URL(served.url);
  url.hostname = "127.0.0.1";
  url.pathname = "/probe";
  for (const host of ["a.example", "b.example"]) {
    const response = await rawHttpRequest(url, {
      headers: { host, origin: `http://${host}` },
    });
    expect(response.status, host).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ allowed: true });
  }
  expect(
    (await rawHttpRequest(url, { headers: { host: "undeclared.example" } }))
      .status,
  ).toBe(403);
  expect(
    (
      await rawHttpRequest(url, {
        headers: { host: "a.example", origin: "http://undeclared.example" },
      })
    ).status,
  ).toBe(403);
});

it("admits declared hosts on a loopback bind alongside the loopback names", async () => {
  const { served } = await start({
    host: "127.0.0.1",
    allowedHosts: mcpAllowedHostsTextSchema.parse("rea.lan"),
    routes: [
      {
        method: "GET",
        path: "/probe",
        handle: () => Response.json({ allowed: true }),
      },
    ],
  });
  const url = new URL(served.url);
  expect(url.hostname).toBe("127.0.0.1");
  url.pathname = "/probe";
  for (const host of ["rea.lan", "127.0.0.1", "localhost"]) {
    const response = await rawHttpRequest(url, {
      headers: {
        host: `${host}:${url.port}`,
        origin: `http://${host}:${url.port}`,
      },
    });
    expect(response.status, host).toBe(200);
  }
  await expectForeignHostRefused(url);
});

it("announces an admitted non-loopback URL and gates it on the operator allowlist", async () => {
  const { served } = await start({
    host: "0.0.0.0",
    allowedHosts: mcpAllowedHostsTextSchema.parse("127.0.0.1"),
  });
  const url = new URL(served.url);
  expect(url.hostname).toBe("127.0.0.1");
  const { client } = await connect(url.toString());
  await expect(echo(client, "allowed")).resolves.toEqual([
    { type: "text", text: "allowed" },
  ]);
  await client.close();
  await expectForeignHostRefused(url);
});

it("reports a port that cannot be bound as a typed listen error naming the cause", async () => {
  const { served } = await start();
  const failed = serveStreamableHttp({
    host: "127.0.0.1",
    port: Number(new URL(served.url).port),
    createMcpServer: () => createEchoServer(() => undefined),
  });
  await expect(failed).rejects.toBeInstanceOf(StreamableHttpListenError);
  await expect(failed).rejects.toThrow(/EADDRINUSE/u);
});

it("keeps the SDK loopback allowlist, plus the bind's own hostname, for every loopback spelling", () => {
  const sdk = ["localhost", "127.0.0.1", "[::1]"];
  expect(hostHeaderAllowlist("127.0.0.1", "127.0.0.1")).toEqual(sdk);
  expect(hostHeaderAllowlist("localhost", "127.0.0.1")).toEqual(sdk);
  expect(hostHeaderAllowlist("LOCALHOST", "::1")).toEqual(sdk);
  expect(hostHeaderAllowlist("::1", "::1")).toEqual(sdk);
  expect(hostHeaderAllowlist("0:0:0:0:0:0:0:1", "::1")).toEqual(sdk);
  expect(hostHeaderAllowlist("127.0.0.2", "127.0.0.2")).toEqual([
    ...sdk,
    "127.0.0.2",
  ]);
  expect(hostHeaderAllowlist("localhost.", "127.0.0.1")).toEqual([
    ...sdk,
    "localhost.",
  ]);
  expect(hostHeaderAllowlist("::ffff:127.0.0.1", "::ffff:127.0.0.1")).toEqual([
    ...sdk,
    "[::ffff:7f00:1]",
  ]);
  expect(hostHeaderAllowlist("192.0.2.10", "192.0.2.10")).toBeUndefined();
  expect(hostHeaderAllowlist("0.0.0.0", "0.0.0.0")).toBeUndefined();
  expect(hostHeaderAllowlist("::", "::")).toBeUndefined();
  expect(hostHeaderAllowlist("example.com", "192.0.2.10")).toBeUndefined();
  expect(hostHeaderAllowlist("not a host", "192.0.2.10")).toBeUndefined();
});

it("refuses requests once the slot is closed and joins an initialize that is still arming", async () => {
  let shutdowns = 0;
  const slot = new McpSessionSlot(
    createEchoServer(() => {
      shutdowns += 1;
    }),
    undefined,
  );
  const arming = slot.handle(initializeRequest());
  await slot.close();
  expect((await arming).status).toBe(503);
  expect(shutdowns).toBe(1);
  expect((await slot.handle(initializeRequest())).status).toBe(503);
});

it("retries unfinished cleanup after a close stage fails instead of replaying the failure", async () => {
  let failures = 1;
  const { served } = await start({
    createMcpServer: () => {
      const server = createEchoServer(() => undefined);
      const original = server.close.bind(server);
      server.close = async () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("provider cleanup failed");
        }
        await original();
      };
      return server;
    },
  });
  await expect(served.close()).rejects.toThrow("provider cleanup failed");
  await expect(served.close()).resolves.toBeUndefined();
  await expect(rawHttpRequest(new URL(served.url))).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});

it("refuses inadmissible sessionless initialize requests without replacing the live session", async () => {
  const { served } = await start();
  const { client } = await connect(served.url);
  const url = new URL(served.url);
  const body = await initializeRequest().text();
  const refusals: ReadonlyArray<Readonly<Record<string, string>>> = [
    { "content-type": "text/plain" },
    { "content-type": "application/json-patch+json" },
    { accept: "application/json-patch+json, text/event-streaming" },
    { accept: "application/json;q=0, text/event-stream" },
    { accept: 'application/json;note=", text/event-stream;x=1"' },
    { accept: "Application/JSON, Text/Event-Stream" },
    { origin: "http://foreign.example" },
  ];
  try {
    for (const headers of refusals) {
      const refused = await rawHttpRequest(url, {
        method: "POST",
        headers: {
          host: url.host,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body,
      });
      if (headers.origin !== undefined) expect(refused.status).toBe(403);
      else {
        expect(refused.status, JSON.stringify(headers)).toBeGreaterThanOrEqual(
          400,
        );
        expect(refused.status, JSON.stringify(headers)).toBeLessThan(500);
      }
    }
    expect(await echo(client, "still here")).toEqual([
      { type: "text", text: "still here" },
    ]);
  } finally {
    await client.close();
  }
});

it("accepts a same-origin browser Origin carrying the bound port on the MCP endpoint and on routes", async () => {
  const { served } = await start({
    routes: [
      { method: "GET", path: "/health", handle: () => new Response("ok") },
    ],
  });
  const url = new URL(served.url);
  const body = await initializeRequest().text();
  for (const name of ["127.0.0.1", "localhost"]) {
    const headers = {
      host: `${name}:${url.port}`,
      origin: `http://${name}:${url.port}`,
    };
    const route = await rawHttpRequest(new URL("/health", url), { headers });
    expect(route.status).toBe(200);
    const initialize = await rawHttpRequest(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });
    expect(initialize.status).toBe(200);
  }
});

it("announces the bound URL even when the log level hides info lines", async () => {
  const logs: string[] = [];
  const logger = pino({ level: "warn" }, { write: (line) => logs.push(line) });
  const { served } = await start({ logger });
  expect(
    logs.map((line) => JSON.parse(line) as Record<string, unknown>),
  ).toContainEqual(
    expect.objectContaining({
      msg: "MCP transport listening",
      url: served.url,
    }),
  );
});

it("classifies loopback from the bound address and lists the configured name beside it", () => {
  const sdk = ["localhost", "127.0.0.1", "[::1]"];
  expect(hostHeaderAllowlist("ip6-localhost", "::1")).toEqual([
    ...sdk,
    "ip6-localhost",
  ]);
  expect(hostHeaderAllowlist("dev.local", "127.0.0.1")).toEqual([
    ...sdk,
    "dev.local",
  ]);
  expect(hostHeaderAllowlist("0.0.0.0", "0.0.0.0")).toBeUndefined();
  expect(hostHeaderAllowlist("dev.local", "192.0.2.10")).toBeUndefined();
});

it.each([
  ["localhost", "192.0.2.10"],
  ["service.localhost", "2001:db8::10"],
])(
  "does not classify configured %s as loopback when bound to %s",
  (host, address) => {
    expect(hostHeaderAllowlist(host, address)).toBeUndefined();
  },
);

it("refuses a scoped IPv6 bind before creating anything and keeps bind failures away from onerror", async () => {
  let factoryCalls = 0;
  const onerror = (): void => {
    throw new Error("onerror must not run during startup");
  };
  await expect(
    serveStreamableHttp({
      host: "fe80::1%lo0",
      port: 0,
      onerror,
      createMcpServer: () => {
        factoryCalls += 1;
        return createEchoServer(() => undefined);
      },
    }),
  ).rejects.toBeInstanceOf(StreamableHttpListenError);
  expect(factoryCalls).toBe(0);
  const { served } = await start();
  await expect(
    serveStreamableHttp({
      host: "127.0.0.1",
      port: Number(new URL(served.url).port),
      onerror,
      createMcpServer: () => createEchoServer(() => undefined),
    }),
  ).rejects.toThrow(/EADDRINUSE/u);
});

it("leaves the instance to its owner when closeInstance is false", async () => {
  let instanceCloses = 0;
  const server = createEchoServer(() => undefined);
  const original = server.close.bind(server);
  server.close = async () => {
    instanceCloses += 1;
    await original();
  };
  const served = await serveStreamableHttp({
    host: "127.0.0.1",
    port: 0,
    closeInstance: false,
    createMcpServer: () => server,
  });
  await served.close();
  expect(instanceCloses).toBe(0);
  await server.close();
  expect(instanceCloses).toBe(1);
});

it("keeps the live session when the new client left before its initialize was probed", async () => {
  const slot = new McpSessionSlot(
    createEchoServer(() => undefined),
    undefined,
  );
  const close = vi.spyOn(
    WebStandardStreamableHTTPServerTransport.prototype,
    "close",
  );
  try {
    expect((await slot.handle(initializeRequest())).status).toBe(200);
    const left = new AbortController();
    left.abort();
    const abandoned = new Request(initializeRequest(), { signal: left.signal });
    expect((await slot.handle(abandoned)).status).toBe(400);
    expect(close).not.toHaveBeenCalled();
    expect((await slot.handle(initializeRequest())).status).toBe(200);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    close.mockRestore();
    await slot.close();
  }
});

it("does not arm a replacement after its HTTP client leaves during session drain", async () => {
  const server = createEchoServer(() => undefined);
  const drainHold = phaseGate();
  const drain = server.drainRequests.bind(server);
  const drainRequests = vi
    .spyOn(server, "drainRequests")
    .mockImplementationOnce(async (timeoutMs) => {
      await drainHold.hold();
      return drain(timeoutMs);
    });
  const connect = vi.spyOn(server, "connect");
  const slot = new McpSessionSlot(server, undefined);
  const caller = new AbortController();
  let replacement: Promise<Response> | undefined;
  try {
    const open = await slot.handle(initializeRequest());
    await expect(initializationResult(open)).resolves.toMatchObject(
      completedInitialization,
    );
    replacement = slot.handle(
      new Request(initializeRequest(), { signal: caller.signal }),
    );
    await drainHold.reached(replacement, "previous session drain");
    caller.abort();
    drainHold.release();

    const abandoned = await replacement;
    expect(connect).toHaveBeenCalledTimes(1);
    expect(abandoned.status).toBe(400);

    const next = await slot.handle(initializeRequest());
    await expect(initializationResult(next)).resolves.toMatchObject(
      completedInitialization,
    );
    expect(connect).toHaveBeenCalledTimes(2);
  } finally {
    caller.abort();
    drainHold.release();
    await Promise.allSettled([replacement]);
    drainRequests.mockRestore();
    connect.mockRestore();
    await slot.close();
  }
});

it("skips the drain retry for an initialize cancelled while queued", async () => {
  const server = createEchoServer(() => undefined);
  const firstDrain = phaseGate<void, boolean>();
  const drain = server.drainRequests.bind(server);
  const drainRequests = vi
    .spyOn(server, "drainRequests")
    .mockImplementationOnce(() => firstDrain.hold())
    .mockResolvedValue(false);
  const slot = new McpSessionSlot(server, undefined);
  const caller = new AbortController();
  let first: Promise<Response> | undefined;
  let cancelled: Promise<Response> | undefined;
  try {
    const open = await slot.handle(initializeRequest());
    await initializationResult(open);
    first = slot.handle(initializeRequest());
    await firstDrain.reached(first, "first replacement drain");

    const request = new Request(initializeRequest(), { signal: caller.signal });
    const probe = request.clone();
    const body = probe.body;
    if (body === null) throw new Error("Expected an initialize request body");
    const classified = phaseArrival();
    const cancelProbe = body.cancel.bind(body);
    vi.spyOn(body, "cancel").mockImplementation((reason) => {
      classified.arrive();
      return cancelProbe(reason);
    });
    vi.spyOn(request, "clone").mockReturnValue(probe);
    cancelled = slot.handle(request);
    await classified.reached(cancelled, "queued replacement classification");
    await new Promise<void>((resolve) => setImmediate(resolve));
    caller.abort(new CallerAbort("client-disconnected"));
    firstDrain.release(false);

    expect((await first).status).toBe(503);
    const abandoned = await cancelled;
    expect({
      status: abandoned.status,
      drains: drainRequests.mock.calls.length,
    }).toEqual({ status: 400, drains: 1 });
    await expect(abandoned.json()).resolves.toMatchObject({
      error: { code: -32000, message: "HTTP request cancelled" },
    });

    drainRequests.mockImplementation(drain);
    const next = await slot.handle(initializeRequest());
    expect(next.status).toBe(200);
    await expect(initializationResult(next)).resolves.toMatchObject(
      completedInitialization,
    );
    expect(drainRequests).toHaveBeenCalledTimes(2);
    expect(next.headers.get("mcp-session-id")).not.toBe(
      open.headers.get("mcp-session-id"),
    );
  } finally {
    caller.abort();
    firstDrain.release(false);
    await Promise.allSettled([first, cancelled]);
    drainRequests.mockRestore();
    await slot.close();
  }
});

it("does not dispatch initialize after its HTTP client leaves during transport connect", async () => {
  const server = createEchoServer(() => undefined);
  const connectHold = phaseGate();
  const connectServer = server.connect.bind(server);
  const connect = vi
    .spyOn(server, "connect")
    .mockImplementationOnce(async (transport) => {
      await connectHold.hold();
      await connectServer(transport);
    });
  const dispatch = vi.spyOn(
    WebStandardStreamableHTTPServerTransport.prototype,
    "handleRequest",
  );
  const slot = new McpSessionSlot(server, undefined);
  const caller = new AbortController();
  const pending = slot.handle(
    new Request(initializeRequest(), { signal: caller.signal }),
  );
  try {
    await connectHold.reached(pending, "transport connect");
    caller.abort();
    connectHold.release();

    const abandoned = await pending;
    expect(dispatch).not.toHaveBeenCalled();
    expect(abandoned.status).toBe(400);

    const next = await slot.handle(initializeRequest());
    await expect(initializationResult(next)).resolves.toMatchObject(
      completedInitialization,
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    caller.abort();
    connectHold.release();
    await Promise.allSettled([pending]);
    dispatch.mockRestore();
    connect.mockRestore();
    await slot.close();
  }
});

it("keeps a session whose transport shutdown failed so the next close retries it", async () => {
  let shutdowns = 0;
  const slot = new McpSessionSlot(
    createEchoServer(() => {
      shutdowns += 1;
    }),
    undefined,
  );
  const close = vi
    .spyOn(WebStandardStreamableHTTPServerTransport.prototype, "close")
    .mockImplementationOnce(() => Promise.reject(new Error("transport stuck")));
  try {
    await slot.handle(initializeRequest());
    await expect(slot.close()).rejects.toThrow("transport stuck");
    expect(shutdowns).toBe(0);
    await expect(slot.close()).resolves.toBeUndefined();
    expect(shutdowns).toBe(1);
    expect((await slot.handle(initializeRequest())).status).toBe(503);
  } finally {
    close.mockRestore();
  }
});

it("retries the instance hook without a live session and closes it once successfully", async () => {
  const failure = new Error("hook failed once");
  const hook = vi.fn(() => {
    if (hook.mock.calls.length === 1) throw failure;
  });
  const { served } = await start({
    createMcpServer: () => createEchoServer(hook),
  });

  await expect(served.close()).rejects.toBe(failure);
  await expect(rawHttpRequest(new URL(served.url))).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
  await expect(served.close()).resolves.toBeUndefined();
  await served.close();
  expect(hook).toHaveBeenCalledTimes(2);
});

it("answers an oversized sessionless POST promptly instead of stalling on the probe", async () => {
  const { served } = await start();
  const { client } = await connect(served.url);
  const url = new URL(served.url);
  await rawHttpRequest(url, {
    method: "POST",
    headers: {
      host: `127.0.0.1:${url.port}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"pad":"${"x".repeat(4_500_000)}"}}`,
  }).then(
    (refused) => {
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
    },
    (cause: unknown) => {
      expect(["EPIPE", "ECONNRESET"]).toContain(
        (cause as { code?: string }).code,
      );
    },
  );
  expect(await echo(client, "still served")).toEqual([
    { type: "text", text: "still served" },
  ]);
  await client.close();
});

it("closes the connection after a reply sent before the request body was read, on a keep-alive client", async () => {
  const { served } = await start();
  const url = new URL(served.url);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const unread = await keepAliveRequest(agent, new URL("/nowhere", url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"never":"read"}',
    });
    expect(unread.status).toBe(404);
    expect(unread.headers.connection).toBe("close");
    await waitForSocketClose(unread.socket);
    const bodyOnGet = await keepAliveRequest(agent, new URL("/nowhere", url), {
      method: "GET",
      headers: { "content-type": "text/plain", "content-length": "15" },
      body: "a body on a GET",
    });
    expect(bodyOnGet.status).toBe(404);
    expect(bodyOnGet.headers.connection).toBe("close");
    await waitForSocketClose(bodyOnGet.socket);
    const bodiless = await keepAliveRequest(agent, new URL("/nowhere", url), {
      method: "GET",
    });
    expect(bodiless.status).toBe(404);
    expect(bodiless.headers.connection).not.toBe("close");
    const repeated = await keepAliveRequest(agent, new URL("/nowhere", url), {
      method: "GET",
    });
    expect(repeated.status).toBe(404);
    expect(repeated.socket).toBe(bodiless.socket);
  } finally {
    agent.destroy();
  }
});

it("answers a method Fetch refuses instead of letting it escape the request guard", async () => {
  const { served } = await start();
  const url = new URL(served.url);
  const trace = await rawHttpRequest(url, {
    method: "TRACE",
    headers: { host: `127.0.0.1:${url.port}` },
  });
  expect(trace.status).toBe(405);
  expect(trace.headers.connection).toBe("close");
  const { client } = await connect(served.url);
  expect(await echo(client, "still alive")).toEqual([
    { type: "text", text: "still alive" },
  ]);
  await client.close();
});

const rawTargetRequest = (
  served: URL,
  target: string,
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: served.hostname,
        port: Number(served.port),
        path: target,
        method: "GET",
        agent: false,
        headers: { host: `127.0.0.1:${served.port}` },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });

it("keeps a network-path request target as a path and refuses absolute-form targets", async () => {
  const seen: string[] = [];
  const { served } = await start({
    routes: [
      {
        method: "GET",
        path: "/card",
        handle: (request) => {
          seen.push(new URL(request.url).host);
          return Response.json({ ok: true });
        },
      },
    ],
  });
  const url = new URL(served.url);
  const networkPath = await rawTargetRequest(url, "//attacker.example/card");
  expect(networkPath.status).toBe(404);
  expect(networkPath.body).toContain(
    "No route for GET //attacker.example/card",
  );
  const absolute = await rawTargetRequest(url, "http://attacker.example/card");
  expect(absolute.status).toBe(400);
  for (const target of ["/public/../mcp", "/public/%2e%2e/mcp", "/./mcp"])
    expect((await rawTargetRequest(url, target)).status).toBe(400);
  expect((await rawTargetRequest(url, "/card?x=1")).status).toBe(200);
  const plain = await rawTargetRequest(url, "/card");
  expect(plain.status).toBe(200);
  expect(seen).toEqual([`127.0.0.1:${url.port}`, `127.0.0.1:${url.port}`]);
});

it("refuses raw fragments without changing an encoded query value", async () => {
  const handled = vi.fn((request: Request) =>
    Response.json({
      token: new URL(request.url).searchParams.get("token"),
      url: request.url,
    }),
  );
  const { served } = await start({
    routes: [{ method: "GET", path: "/plain", handle: handled }],
  });
  const url = new URL(served.url);
  for (const target of ["/plain?token=a#b", "/plain?token=a#"])
    expect((await rawTargetRequest(url, target)).status).toBe(400);
  expect(handled).not.toHaveBeenCalled();
  const valid = await rawTargetRequest(url, "/plain?token=a%23b");
  expect(valid.status).toBe(200);
  expect(JSON.parse(valid.body)).toEqual({
    token: "a#b",
    url: `${url.origin}/plain?token=a%23b`,
  });
});

it("refuses initialize batches before the first session and during a live session", async () => {
  const { served } = await start();
  const url = new URL(served.url);
  const initialize: unknown = JSON.parse(await initializeRequest().text());
  const assertRefused = async (messages: readonly unknown[]) => {
    const refused = await rawHttpRequest(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(messages),
    });
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body)).toMatchObject({
      id: null,
      error: {
        code: -32600,
        message: "Initialize must be a single JSON-RPC object, not a batch",
      },
    });
  };

  await assertRefused([initialize]);
  const { client } = await connect(served.url);
  try {
    await assertRefused([initialize]);
    await assertRefused([
      initialize,
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    expect(await echo(client, "not evicted")).toEqual([
      { type: "text", text: "not evicted" },
    ]);
  } finally {
    await client.close();
  }
});

it("closes the connection when a route read only part of the body and keeps it after a full read", async () => {
  const { served } = await start({
    routes: [
      {
        method: "POST",
        path: "/partial",
        handle: async (request) => {
          const reader = request.body?.getReader();
          await reader?.read();
          return new Response("stopped early");
        },
      },
      {
        method: "POST",
        path: "/whole",
        handle: async (request) =>
          Response.json({ bytes: (await request.text()).length }),
      },
    ],
  });
  const url = new URL(served.url);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const body = "x".repeat(256 * 1024);
  try {
    const partial = await keepAliveRequest(agent, new URL("/partial", url), {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": String(body.length),
      },
      body,
    });
    expect(partial.status).toBe(200);
    expect(partial.headers.connection).toBe("close");
    await waitForSocketClose(partial.socket);
    const whole = await keepAliveRequest(agent, new URL("/whole", url), {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": String(body.length),
      },
      body,
    });
    expect(whole.status).toBe(200);
    expect(whole.headers.connection).not.toBe("close");
    const repeated = await keepAliveRequest(agent, new URL("/whole", url), {
      method: "POST",
      headers: { "content-length": "1" },
      body: "x",
    });
    expect(repeated.status).toBe(200);
    expect(repeated.socket).toBe(whole.socket);
  } finally {
    agent.destroy();
  }
});

it.each(["replacement", "DELETE"])(
  "waits for a cancelled tool's finally block before reusing the instance after %s",
  async (ending) => {
    const toolRun = phaseGate();
    const toolAbort = phaseArrival();
    let state = "initial";
    let connections = 0;
    const { served } = await start({
      createMcpServer: () => {
        const server = createEchoServer(() => undefined);
        const connectServer = server.connect.bind(server);
        server.connect = async (transport) => {
          connections += 1;
          await connectServer(transport);
        };
        server.registerTool(
          "slow",
          { inputSchema: z.object({}) },
          async (_args, context) => {
            context.mcpReq.signal.addEventListener(
              "abort",
              () => toolAbort.arrive(),
              { once: true },
            );
            try {
              await toolRun.hold();
              return { content: [] };
            } finally {
              state = "old-finally";
            }
          },
        );
        return server;
      },
    });
    const first = await connect(served.url);
    let next: Awaited<ReturnType<typeof connect>> | undefined;
    let replacement: ReturnType<typeof connect> | undefined;
    let deletion:
      | ReturnType<typeof first.transport.terminateSession>
      | undefined;
    const request = first.client
      .callTool({ name: "slow", arguments: {} })
      .catch(() => undefined);
    try {
      await toolRun.reached(request, "tool start");
      deletion =
        ending === "DELETE" ? first.transport.terminateSession() : undefined;
      if (deletion !== undefined)
        await toolAbort.reached(deletion, "tool cancellation");
      let connected = false;
      replacement = connect(served.url).then((value) => {
        connected = true;
        next = value;
        return value;
      });
      await toolAbort.reached(replacement, "tool cancellation");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(connections).toBe(1);
      expect(connected).toBe(false);
      expect(state).toBe("initial");
      toolRun.release();
      await deletion;
      const connectedNext = await replacement;
      expect(state).toBe("old-finally");
      await expect(echo(connectedNext.client, "new session")).resolves.toEqual([
        { type: "text", text: "new session" },
      ]);
    } finally {
      toolRun.release();
      await closeVerifierResources([
        () => first.client.close(),
        async () => {
          await Promise.allSettled([request, deletion, replacement]);
        },
        async () => {
          await next?.client.close();
        },
      ]);
    }
  },
);

it.each(["ready", "failure"] as const)(
  "keeps plain routes unavailable while the factory is pending before %s",
  async (outcome) => {
    const port = await listenEphemeral();
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    const announcements: string[] = [];
    const logger = pino(
      {},
      {
        write(line) {
          if (line.includes("MCP transport listening"))
            announcements.push(line);
        },
      },
    );
    const factoryStart = phaseGate();
    const failure = new Error("provider unavailable");
    const handled = vi.fn(() => new Response("ready"));
    const starting = serveStreamableHttp({
      host: "127.0.0.1",
      port,
      logger,
      createMcpServer: async () => {
        await factoryStart.hold();
        if (outcome === "failure") throw failure;
        return createEchoServer(() => undefined);
      },
      routes: [{ method: "GET", path: "/pending", handle: handled }],
    });
    const settled = starting.catch(() => undefined);
    try {
      await factoryStart.reached(starting, "factory start");
      expect((await fetch(new URL("/pending", url))).status).toBe(503);
      expect(handled).not.toHaveBeenCalled();
      expect(announcements).toEqual([]);
      factoryStart.release();
      if (outcome === "failure") {
        await expect(starting).rejects.toBe(failure);
        await expect(rawHttpRequest(url)).rejects.toMatchObject({
          code: "ECONNREFUSED",
        });
        expect(announcements).toEqual([]);
        await start({ port });
      } else {
        await starting;
        expect(announcements).toHaveLength(1);
        expect((await fetch(new URL("/pending", url))).status).toBe(200);
        expect(handled).toHaveBeenCalledTimes(1);
      }
    } finally {
      factoryStart.release();
      await (await settled)?.close();
    }
  },
);

it.each(["open stream", "late response"])(
  "joins response-body cancellation before provider hooks for %s",
  async (timing) => {
    const routeStart = phaseArrival();
    const bodyCancel = phaseGate();
    const { served, shutdownHooks } = await start({
      routes: [
        {
          method: "GET",
          path: "/stream",
          handle: async (request) => {
            routeStart.arrive();
            if (timing === "late response")
              await new Promise<void>((resolve) => {
                request.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode("data: ready\n\n"),
                  );
                },
                async cancel() {
                  await bodyCancel.hold();
                },
              }),
            );
          },
        },
      ],
    });
    const response = fetch(new URL("/stream", served.url)).catch(
      () => undefined,
    );
    let closing: Promise<void> | undefined;
    try {
      await routeStart.reached(response, "route start");
      if (timing === "open stream") await response;
      let closed = false;
      closing = served.prepareShutdown().then(() => {
        closed = true;
      });
      await bodyCancel.reached(closing, "body cancellation");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(shutdownHooks()).toBe(0);
      bodyCancel.release();
      await closing;
      expect(shutdownHooks()).toBe(1);
    } finally {
      bodyCancel.release();
      await closeVerifierResources([
        async () => {
          await (closing ?? served.close());
        },
        async () => {
          await (await response)?.body?.cancel().catch(() => undefined);
        },
      ]);
    }
  },
);

it.each(["chunk", "headers"])(
  "joins response cleanup after an output failure in %s",
  async (failure) => {
    const responseCleanup = phaseGate();
    let cancelled = 0;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          failure === "chunk"
            ? ({} as unknown as Uint8Array)
            : new TextEncoder().encode("pending"),
        );
      },
      async cancel() {
        cancelled += 1;
        await responseCleanup.hold();
      },
    });
    const { served, shutdownHooks } = await start({
      maxConcurrentDispatches: 1,
      routes: [
        { method: "GET", path: "/health", handle: () => new Response("ok") },
        {
          method: "GET",
          path: "/broken",
          handle: () =>
            new Response(
              source,
              failure === "headers"
                ? { headers: { "x-invalid": "\u0001" } }
                : undefined,
            ),
        },
      ],
    });
    const received = fetch(new URL("/broken", served.url))
      .then(async (response) => {
        await response.arrayBuffer();
      })
      .catch(() => undefined);
    let closing: Promise<void> | undefined;
    try {
      await waitFor(() => {
        expect(cancelled).toBe(1);
      });
      expect((await fetch(new URL("/health", served.url))).status).toBe(429);
      let closed = false;
      closing = served.prepareShutdown().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(shutdownHooks()).toBe(0);
      responseCleanup.release();
      await closing;
      expect(shutdownHooks()).toBe(1);
      expect(cancelled).toBe(1);
    } finally {
      responseCleanup.release();
      await source.cancel().catch(() => undefined);
      await closing;
      await received;
    }
  },
);

it("keeps HEAD delivery prompt while joining a retained tee's cleanup on shutdown", async () => {
  let sourceClosed = false;
  const original = new Response(
    new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => undefined),
      cancel: () => {
        sourceClosed = true;
      },
    }),
  );
  const { served, shutdownHooks } = await start({
    routes: [
      { method: "HEAD", path: "/cached", handle: () => original.clone() },
    ],
  });
  const response = await fetch(new URL("/cached", served.url), {
    method: "HEAD",
  });
  expect(response.status).toBe(200);
  let closed = false;
  const closing = served.prepareShutdown().then(() => {
    closed = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(sourceClosed).toBe(false);
    expect(shutdownHooks()).toBe(0);
    await original.body?.cancel();
    await closing;
    expect(sourceClosed).toBe(true);
    expect(shutdownHooks()).toBe(1);
  } finally {
    await original.body?.cancel();
    await closing;
  }
});

it.each(["GET", "HEAD"])(
  "keeps admission and shutdown available after a %s response source errors",
  async (method) => {
    const failure = new Error("response source failed");
    const pullHold = phaseGate();
    const cancel = vi.fn();
    const { served, shutdownHooks } = await start({
      routes: [
        { method: "GET", path: "/health", handle: () => new Response("ok") },
        {
          method,
          path: "/broken-source",
          handle: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  if (method === "HEAD") controller.error(failure);
                  else controller.enqueue(new TextEncoder().encode("ready"));
                },
                async pull(controller) {
                  await pullHold.hold();
                  controller.error(failure);
                },
                cancel,
              }),
            ),
        },
      ],
    });
    try {
      const failed = await fetch(new URL("/broken-source", served.url), {
        method,
      });
      expect(failed.status).toBe(200);
      if (method === "GET") {
        const body = failed.arrayBuffer();
        await pullHold.reached(body, "response source pull");
        pullHold.release();
        await expect(body).rejects.toBeInstanceOf(Error);
      }

      expect(cancel).not.toHaveBeenCalled();
      const healthy = await fetch(new URL("/health", served.url));
      expect(healthy.status).toBe(200);
      await expect(healthy.text()).resolves.toBe("ok");

      await served.close();
      expect(shutdownHooks()).toBe(1);
    } finally {
      pullHold.release();
      await served.close().catch(() => undefined);
      servers.splice(servers.indexOf(served), 1);
    }
  },
);

it("retains failed response cleanup and blocks provider teardown and further admission", async () => {
  const failure = new Error("response finalizer failed");
  const { served, shutdownHooks } = await start({
    routes: [
      { method: "GET", path: "/health", handle: () => new Response("ok") },
      {
        method: "GET",
        path: "/failed",
        handle: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("ready"));
              },
              cancel: () => Promise.reject(failure),
            }),
          ),
      },
    ],
  });
  const response = await fetch(new URL("/failed", served.url));
  try {
    await response.body?.cancel();
    await waitFor(async () => {
      const refused = await fetch(new URL("/health", served.url));
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBeNull();
    });
    await expect(served.prepareShutdown()).rejects.toMatchObject({
      _tag: "ProviderAdapterError",
      cleanupIncomplete: true,
      cleanupResources: ["MCP HTTP response source"],
      diagnostics: { failed_cleanup_count: 1 },
      cause: expect.any(AggregateError),
    });
    await expect(served.close()).rejects.toBeInstanceOf(ProviderCleanupError);
    expect(shutdownHooks()).toBe(0);
    await expect(rawHttpRequest(new URL(served.url))).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  } finally {
    await served.close().catch(() => undefined);
    servers.splice(servers.indexOf(served), 1);
  }
});

it("retains plain-response admission until asynchronous cancellation settles", async () => {
  const streamCancel = phaseGate();
  const health = vi.fn(() => new Response("ok"));
  const { served } = await start({
    maxConcurrentDispatches: 1,
    routes: [
      { method: "GET", path: "/health", handle: health },
      {
        method: "GET",
        path: "/stream",
        handle: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("ready"));
              },
              async cancel() {
                await streamCancel.hold();
              },
            }),
          ),
      },
    ],
  });
  const response = await fetch(new URL("/stream", served.url));
  try {
    expect((await fetch(new URL("/health", served.url))).status).toBe(429);
    await response.body?.cancel();
    await streamCancel.reached(
      new Promise(() => {}),
      "server stream cancellation",
    );
    expect((await fetch(new URL("/health", served.url))).status).toBe(429);
    expect(health).not.toHaveBeenCalled();
    streamCancel.release();
    await waitFor(async () => {
      expect((await fetch(new URL("/health", served.url))).status).toBe(200);
    });
  } finally {
    streamCancel.release();
    await response.body?.cancel();
  }
});

it.each(["pending handler", "open response"])(
  "closes a peer pipelining behind a %s without queuing refusals",
  async (mode) => {
    const firstRoute = phaseArrival();
    const fallback = phaseGate();
    let finalized = 0;
    let secondCalled = 0;
    const held = async (request: Request) => {
      try {
        await Promise.race([
          fallback.hold(),
          new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ]);
      } finally {
        finalized += 1;
      }
      return new Response("done");
    };
    const health = vi.fn(() => new Response("ok"));
    const { served } = await start({
      maxConcurrentDispatches: 2,
      routes: [
        {
          method: "GET",
          path: "/first",
          handle: (request) => {
            firstRoute.arrive();
            return mode === "pending handler"
              ? held(request)
              : new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(
                        new TextEncoder().encode("data: ready\n\n"),
                      );
                    },
                  }),
                );
          },
        },
        {
          method: "GET",
          path: "/second",
          handle: (request) => {
            secondCalled += 1;
            return held(request);
          },
        },
        { method: "GET", path: "/health", handle: health },
      ],
    });
    const url = new URL(served.url);
    const socket = connectTcp(Number(url.port), url.hostname);
    socket.on("error", () => undefined);
    socket.on("data", () => undefined);
    const request = (path: string) =>
      `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`;
    try {
      await new Promise<void>((resolve) => {
        socket.once("connect", resolve);
      });
      const socketClosed = new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
      });
      socket.write(request("/first"));
      await firstRoute.reached(socketClosed, "first pipelined route");
      socket.write(request("/second"));
      socket.write(request("/health").repeat(32));
      await waitFor(() => {
        expect(socket.destroyed).toBe(true);
      });
      await waitFor(() => {
        expect(finalized).toBe(mode === "pending handler" ? 1 : 0);
      });
      expect(secondCalled).toBe(0);
      expect(health).not.toHaveBeenCalled();
    } finally {
      fallback.release();
      socket.destroy();
    }
  },
);

it.each(["prepareShutdown", "close"] as const)(
  "waits for plain-route finalizers before provider hooks during %s",
  async (method) => {
    const routeStart = phaseArrival();
    const routeFinalizer = phaseGate();
    const { served, shutdownHooks } = await start({
      routes: [
        {
          method: "GET",
          path: "/pending",
          handle: async (request) => {
            routeStart.arrive();
            try {
              await new Promise<void>((resolve) => {
                request.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
            } finally {
              await routeFinalizer.hold();
            }
            return new Response("done");
          },
        },
      ],
    });
    const response = fetch(new URL("/pending", served.url)).catch(
      () => undefined,
    );
    let closing: Promise<void> | undefined;
    try {
      await routeStart.reached(response, "route start");
      let closed = false;
      closing = served[method]().then(() => {
        closed = true;
      });
      await routeFinalizer.reached(closing, "route finalizer");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(shutdownHooks()).toBe(0);
      routeFinalizer.release();
      await closing;
      expect(shutdownHooks()).toBe(1);
    } finally {
      routeFinalizer.release();
      await closeVerifierResources([
        async () => {
          await (closing ?? served.close());
        },
        async () => {
          await response;
        },
      ]);
    }
  },
);

it("retains admission for an unread upload attached to a long response", async () => {
  const { served } = await start({
    maxConcurrentDispatches: 1,
    routes: [
      { method: "GET", path: "/health", handle: () => new Response("ok") },
      {
        method: "POST",
        path: "/stream",
        handle: async (request) => {
          const reader = request.body?.getReader();
          await reader?.read();
          reader?.releaseLock();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: ready\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    ],
  });
  let received = false;
  const upload = httpRequest(
    new URL("/stream", served.url),
    {
      method: "POST",
      headers: { "content-length": "1024" },
    },
    (response) => {
      response.once("data", () => {
        received = true;
      });
      response.once("error", () => undefined);
      response.resume();
    },
  );
  upload.once("error", () => undefined);
  upload.write("prefix");
  try {
    await waitFor(() => {
      expect(received).toBe(true);
    });
    expect((await fetch(new URL("/health", served.url))).status).toBe(429);
    upload.destroy();
    await waitFor(async () => {
      expect((await fetch(new URL("/health", served.url))).status).toBe(200);
    });
  } finally {
    upload.destroy();
  }
});

it("bounds HTTP input dispatch globally and releases admission when an upload leaves", async () => {
  const { served } = await start({
    maxConcurrentDispatches: 2,
    routes: [
      { method: "GET", path: "/health", handle: () => new Response("ok") },
    ],
  });
  const first = await connect(served.url);
  const uploads: ReturnType<typeof httpRequest>[] = [];
  const pending: Promise<void>[] = [];
  try {
    for (let i = 0; i < 2; i += 1) {
      pending.push(
        new Promise<void>((resolve) => {
          const upload = httpRequest(
            served.url,
            {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
              },
            },
            (response) => {
              response.resume();
              response.once("end", resolve);
              response.once("error", () => resolve());
            },
          );
          uploads.push(upload);
          upload.once("error", () => resolve());
          upload.write('{"jsonrpc":"2.0",');
        }),
      );
    }
    await waitFor(async () => {
      expect((await fetch(new URL("/health", served.url))).status).toBe(429);
    });
    const refused = await rawHttpRequest(new URL(served.url), {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "content-length": String(4 * 1024 * 1024),
      },
    });
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBe("1");
    expect(refused.headers.connection).toBe("close");
    uploads[0]?.destroy();
    await pending[0];
    await waitFor(async () => {
      expect((await fetch(new URL("/health", served.url))).status).toBe(200);
    });
    expect(await echo(first.client, "kept during overload")).toEqual([
      { type: "text", text: "kept during overload" },
    ]);
  } finally {
    for (const upload of uploads) upload.destroy();
    await Promise.all(pending);
    await first.client.close();
  }
});

it.each([
  { status: 406, headers: { accept: "application/json" } },
  { status: 415, headers: { "content-type": "text/plain" } },
  { status: 413, headers: { "content-length": String(8 * 1024 * 1024) } },
])(
  "releases an unread body when the SDK refuses it with $status, keeping the live session",
  async ({ status, headers }) => {
    const slot = new McpSessionSlot(
      createEchoServer(() => undefined),
      undefined,
    );
    const opened = await slot.handle(initializeRequest());
    const sessionId = opened.headers.get("mcp-session-id") ?? "";
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      { cancel: cancelled },
      { highWaterMark: 0 },
    );
    const requestHeaders = new Headers({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": sessionId,
    });
    for (const [name, value] of Object.entries(headers))
      if (value !== undefined) requestHeaders.set(name, value);
    try {
      const refused = await slot.handle(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: requestHeaders,
          body,
          duplex: "half",
        } as RequestInit),
      );
      expect(refused.status).toBe(status);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cancelled).toHaveBeenCalledTimes(1);
      const live = await slot.handle(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-session-id": sessionId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "echo", arguments: { text: "kept" } },
          }),
        }),
      );
      expect(live.status).toBe(200);
      expect(live.headers.get("mcp-session-id")).toBe(sessionId);
      expect(await live.text()).toContain('"text":"kept"');
    } finally {
      await slot.close();
    }
  },
);

it.each(["DELETE", "shutdown"])(
  "ends a real HTTP request with an unfinished upload during %s",
  async (ending) => {
    const { served, shutdownHooks } = await start();
    const first = await connect(served.url);
    const entered = vi.spyOn(
      WebStandardStreamableHTTPServerTransport.prototype,
      "handleRequest",
    );
    let next: Awaited<ReturnType<typeof connect>> | undefined;
    let upload!: ReturnType<typeof httpRequest>;
    const response = new Promise<number | undefined>((resolve, reject) => {
      upload = httpRequest(
        served.url,
        {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-session-id": first.transport.sessionId ?? "",
          },
        },
        (reply) => {
          reply.resume();
          reply.once("end", () => resolve(reply.statusCode));
          reply.once("error", reject);
        },
      );
      upload.once("error", (cause) => {
        if (ending === "shutdown") resolve(undefined);
        else reject(cause);
      });
      upload.write('{"jsonrpc":"2.0","id":2,"method":"tools/call",');
    });
    try {
      await waitFor(() => {
        expect(
          entered.mock.calls.some(
            ([request]) =>
              request.method === "POST" &&
              request.headers.get("mcp-session-id") ===
                first.transport.sessionId,
          ),
        ).toBe(true);
      });
      if (ending === "DELETE") {
        await first.transport.terminateSession();
        expect(await response).toBe(404);
        next = await connect(served.url);
        expect(await echo(next.client, "after upload")).toEqual([
          { type: "text", text: "after upload" },
        ]);
        expect(shutdownHooks()).toBe(0);
      } else {
        await served.close();
        await response;
        expect(shutdownHooks()).toBe(1);
      }
    } finally {
      upload.destroy();
      entered.mockRestore();
      await first.client.close();
      await next?.client.close();
    }
  },
);

it.each(["replacement", "DELETE", "shutdown"])(
  "refuses an old session's tool body that finishes reading after %s",
  async (ending) => {
    const server = createEchoServer(() => undefined);
    const called = vi.fn(() => ({ content: [] }));
    server.registerTool("record", { inputSchema: z.object({}) }, called);
    const slot = new McpSessionSlot(server, undefined);
    const opened = await slot.handle(initializeRequest());
    const sessionId = opened.headers.get("mcp-session-id");
    expect(sessionId).toEqual(expect.any(String));
    const requestBodyRead = phaseGate();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await requestBodyRead.hold();
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "record", arguments: {} },
              }),
            ),
          );
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const pending = slot.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": sessionId ?? "",
        },
        body,
        duplex: "half",
      } as RequestInit),
    );
    try {
      await requestBodyRead.reached(pending, "request body read");
      if (ending === "shutdown") await slot.close();
      else {
        if (ending === "DELETE") {
          const deleted = await slot.handle(
            new Request("http://127.0.0.1/mcp", {
              method: "DELETE",
              headers: { "mcp-session-id": sessionId ?? "" },
            }),
          );
          expect(deleted.status).toBe(200);
        }
        const next = await slot.handle(initializeRequest());
        expect(next.status).toBe(200);
        expect(next.headers.get("mcp-session-id")).not.toBe(sessionId);
      }
      requestBodyRead.release();
      const refused = await pending;
      expect(refused.status).toBe(404);
      await expect(refused.json()).resolves.toMatchObject({
        error: { message: "Session not found" },
      });
      expect(called).not.toHaveBeenCalled();
    } finally {
      requestBodyRead.release();
      await pending;
      await slot.close();
    }
  },
);

it.each(["replacement", "shutdown"])(
  "does not start old-session tools across %s at sampled SDK dispatch orderings",
  async (ending) => {
    const late: number[] = [];
    for (let offset = 0; offset < 40; offset += 1) {
      let ended = false;
      let connections = 0;
      const server = createEchoServer(() => undefined);
      const connectServer = server.connect.bind(server);
      server.connect = async (transport) => {
        connections += 1;
        if (connections > 1) ended = true;
        await connectServer(transport);
      };
      server.registerTool("record", { inputSchema: z.object({}) }, () => {
        if (ended) late.push(offset);
        return { content: [] };
      });
      const slot = new McpSessionSlot(server, undefined);
      const opened = await slot.handle(initializeRequest());
      const pending = slot.handle(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "record", arguments: {} },
          }),
        }),
      );
      try {
        for (let step = 0; step < offset; step += 1) await Promise.resolve();
        if (ending === "replacement") {
          expect((await slot.handle(initializeRequest())).status).toBe(200);
        } else {
          await slot.close();
          ended = true;
        }
        const response = await pending;
        await response.body?.cancel();
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        await slot.close();
      }
    }
    expect(late).toEqual([]);
  },
);

it.each(["after timeout", "during drain"])(
  "automatically completes shutdown %s when the retained handler settles",
  async (shutdownTiming) => {
    const toolStart = phaseGate();
    const sessionDrain = phaseArrival();
    let shutdowns = 0;
    const { served } = await start({
      sessionDrainTimeoutMs: 0,
      createMcpServer: () => {
        const server = createEchoServer(() => {
          shutdowns += 1;
        });
        const drain = server.drainRequests.bind(server);
        vi.spyOn(server, "drainRequests").mockImplementation((timeoutMs) => {
          const result = drain(timeoutMs);
          sessionDrain.arrive();
          return result;
        });
        server.registerTool("slow", { inputSchema: z.object({}) }, async () => {
          await toolStart.hold();
          return { content: [] };
        });
        return server;
      },
    });
    const first = await connect(served.url);
    const request = first.client
      .callTool({ name: "slow", arguments: {} })
      .catch(() => undefined);
    let replacement: Promise<Response | undefined> | undefined;
    let pendingClose: Promise<void> | undefined;
    try {
      await toolStart.reached(request, "tool start");
      replacement = fetch(served.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: await initializeRequest().text(),
      }).catch((cause: unknown) => {
        if (shutdownTiming === "during drain") return undefined;
        throw cause;
      });
      await sessionDrain.reached(replacement, "session drain");
      pendingClose =
        shutdownTiming === "during drain" ? served.close() : undefined;
      const refused = await replacement;
      if (shutdownTiming === "after timeout") expect(refused?.status).toBe(503);
      let closed = false;
      const closing = (pendingClose ?? served.close()).then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(shutdowns).toBe(0);
      toolStart.release();
      await closing;
      expect(shutdowns).toBe(1);
    } finally {
      toolStart.release();
      await closeVerifierResources([
        () => first.client.close(),
        async () => {
          await Promise.allSettled([request, replacement]);
        },
        async () => {
          await pendingClose;
        },
      ]);
    }
  },
);

it.each(["replacement", "shutdown", "DELETE"] as const)(
  "tells a pending Evidence tool who ended its session after %s",
  async (ending) => {
    const toolStart = phaseGate();
    const toolAbort = phaseArrival<unknown>();
    const { served } = await start({
      createMcpServer: () => {
        const server = new EvidenceMcpServer(
          { name: "owner-close-http", version: "1" },
          { capabilities: {} },
          () => ok("added"),
          createToolResultDelivery(4096),
        );
        server.registerTool(
          "held",
          { inputSchema: z.strictObject({}) },
          async (_args, context) => {
            context.mcpReq.signal.addEventListener(
              "abort",
              () => toolAbort.arrive(context.mcpReq.signal.reason),
              { once: true },
            );
            await toolStart.hold();
            return { content: [] };
          },
        );
        return server;
      },
    });
    const first = await connect(served.url);
    const request = first.client
      .callTool({ name: "held", arguments: {} })
      .catch(() => undefined);
    let ended: Promise<unknown> | undefined;
    try {
      await toolStart.reached(request, "tool start");
      ended =
        ending === "DELETE"
          ? first.transport.terminateSession()
          : ending === "shutdown"
            ? served.prepareShutdown()
            : connect(served.url).then((next) => next.client.close());
      const reason = await toolAbort.reached(ended, "tool abort");
      if (ending === "DELETE") expect(reason).toBeInstanceOf(CallerAbort);
      else expect(reason).toBe(OwnerCancellation.ownerClosed);
    } finally {
      toolStart.release();
      await closeVerifierResources([
        () => first.client.close(),
        async () => {
          await Promise.allSettled([request, ended]);
        },
      ]);
    }
  },
);
