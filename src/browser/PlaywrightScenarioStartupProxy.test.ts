import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProcessOwnershipEvidenceOwner } from "../process/ProcessOwnershipEvidence.js";
import {
  createPlaywrightScenarioStartupProxy,
  parseDevToolsActivePort,
  terminateCoordinatedChromiumProcess,
  type PlaywrightScenarioStartupProxy,
} from "./PlaywrightScenarioStartupProxy.js";

interface FakeUpstream {
  readonly wsUrl: string;
  readonly received: unknown[];
  sendToClient(message: unknown): void;
  close(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

const startFakeUpstream = async (): Promise<FakeUpstream> => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const received: unknown[] = [];
  let clientSocket: WebSocket | undefined;
  let connectedResolve: (() => void) | undefined;
  const connected = new Promise<void>((resolve) => {
    connectedResolve = resolve;
  });

  wss.on("connection", (socket) => {
    clientSocket = socket;
    connectedResolve?.();
    socket.on("message", (data) => {
      received.push(JSON.parse(data.toString("utf8")));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string")
    throw new Error("Expected TCP address");
  const wsUrl = `ws://127.0.0.1:${String(addr.port)}/devtools/browser/fake`;

  const close = async (): Promise<void> => {
    clientSocket?.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    wsUrl,
    received,
    sendToClient: (message) => {
      if (clientSocket?.readyState === WebSocket.OPEN) {
        clientSocket.send(JSON.stringify(message));
        return;
      }
      void connected.then(() => {
        if (clientSocket?.readyState === WebSocket.OPEN)
          clientSocket.send(JSON.stringify(message));
      });
    },
    close,
  };
};

const connectClient = async (endpoint: string): Promise<WebSocket> => {
  const socket = new WebSocket(endpoint);
  await once(socket, "open");
  cleanups.push(async () => {
    socket.terminate();
  });
  return socket;
};

const waitForMessages = async (
  list: readonly unknown[],
  count: number,
): Promise<void> => {
  for (let i = 0; i < 100; i += 1) {
    if (list.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `Timed out waiting for ${String(count)} messages (received ${String(list.length)}).`,
  );
};

describe("parseDevToolsActivePort", () => {
  it("normalizes a valid 2-line file into a loopback browser socket URL", () => {
    expect(
      parseDevToolsActivePort("45123\r\n/devtools/browser/abc-123\r\n"),
    ).toBe("ws://127.0.0.1:45123/devtools/browser/abc-123");
  });

  it.each([
    "",
    "0\n/devtools/browser/abc",
    "70000\n/devtools/browser/abc",
    "45123\n/json/version",
    "45123\n/devtools/browser/",
    "45123\n/devtools/browser/bad id",
    "45123\n/devtools/browser/abc\nextra",
  ])("rejects malformed DevToolsActivePort content (%j)", (content) => {
    expect(() => parseDevToolsActivePort(content)).toThrow(
      /DevToolsActivePort/,
    );
  });
});

describe("createPlaywrightScenarioStartupProxy", () => {
  const startProxy = async (
    upstreamWsUrl: string,
  ): Promise<PlaywrightScenarioStartupProxy> => {
    const proxy = await createPlaywrightScenarioStartupProxy(upstreamWsUrl);
    cleanups.push(() => proxy.close());
    return proxy;
  };

  it("serves /json/version on loopback and rejects unexpected HTTP/WebSocket paths", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const parsed = new URL(proxy.endpoint);

    const versionRes = await fetch(
      `http://127.0.0.1:${parsed.port}/json/version`,
    );
    expect(versionRes.status).toBe(200);
    await expect(versionRes.json()).resolves.toEqual({
      webSocketDebuggerUrl: proxy.endpoint,
    });

    const notFound = await fetch(`http://127.0.0.1:${parsed.port}/other`);
    expect(notFound.status).toBe(404);

    const badWs = new WebSocket(
      `ws://127.0.0.1:${parsed.port}/devtools/browser/wrong`,
    );
    await expect(once(badWs, "error")).resolves.toBeDefined();
    badWs.terminate();

    const rawStatus = await new Promise<number | undefined>((resolve) => {
      const req = httpRequest(
        `http://127.0.0.1:${parsed.port}/json/list`,
        (res) => resolve(res.statusCode),
      );
      req.end();
    });
    expect(rawStatus).toBe(404);
  });

  it("rejects HTTP discovery and WebSocket upgrades with unexpected Host or Origin headers", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const parsed = new URL(proxy.endpoint);

    const reboundHostStatus = await new Promise<number | undefined>(
      (resolve) => {
        const req = httpRequest(
          `http://127.0.0.1:${parsed.port}/json/version`,
          { headers: { host: `evil.test:${parsed.port}` } },
          (res) => resolve(res.statusCode),
        );
        req.end();
      },
    );
    expect(reboundHostStatus).toBe(403);

    const originHeaderStatus = await new Promise<number | undefined>(
      (resolve) => {
        const req = httpRequest(
          `http://127.0.0.1:${parsed.port}/json/version`,
          { headers: { origin: `http://127.0.0.1:${parsed.port}` } },
          (res) => resolve(res.statusCode),
        );
        req.end();
      },
    );
    expect(originHeaderStatus).toBe(403);

    const reboundWs = new WebSocket(proxy.endpoint, {
      headers: { host: `evil.test:${parsed.port}` },
    });
    await expect(once(reboundWs, "error")).resolves.toBeDefined();
    reboundWs.terminate();

    const browserOriginWs = new WebSocket(proxy.endpoint, {
      headers: { origin: "https://evil.test" },
    });
    await expect(once(browserOriginWs, "error")).resolves.toBeDefined();
    browserOriginWs.terminate();
  });

  it("survives a client that resets a forbidden WebSocket upgrade", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const parsed = new URL(proxy.endpoint);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const socket = connect(Number(parsed.port), "127.0.0.1");
      await once(socket, "connect");
      socket.write(
        [
          `GET ${parsed.pathname} HTTP/1.1`,
          `Host: 127.0.0.1:${parsed.port}`,
          "Origin: https://evil.test",
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n"),
      );
      await once(socket, "data");
      socket.resetAndDestroy();
      await once(socket, "close");
    }

    const status = await new Promise<number | undefined>((resolve) => {
      const req = httpRequest(
        `http://127.0.0.1:${parsed.port}/json/version`,
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.end();
    });
    expect(status).toBe(200);
  });

  it("survives HTTP and WebSocket requests whose path cannot be parsed", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const parsed = new URL(proxy.endpoint);

    const httpSocket = connect(Number(parsed.port), "127.0.0.1");
    await once(httpSocket, "connect");
    httpSocket.write(
      [
        "GET //[ HTTP/1.1",
        `Host: 127.0.0.1:${parsed.port}`,
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    const [httpResponse] = (await once(httpSocket, "data")) as [Buffer];
    expect(httpResponse.toString("latin1")).toMatch(/^HTTP\/1\.1 404 /);
    httpSocket.destroy();

    const upgradeSocket = connect(Number(parsed.port), "127.0.0.1");
    await once(upgradeSocket, "connect");
    upgradeSocket.on("error", () => undefined);
    upgradeSocket.write(
      [
        "GET //[ HTTP/1.1",
        `Host: 127.0.0.1:${parsed.port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n"),
    );
    await once(upgradeSocket, "close");

    const status = await new Promise<number | undefined>((resolve) => {
      const req = httpRequest(
        `http://127.0.0.1:${parsed.port}/json/version`,
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.end();
    });
    expect(status).toBe(200);
  });

  it("holds Runtime.runIfWaitingForDebugger and subsequent session messages only for enabled canAccessOpener page targets", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const client = await connectClient(proxy.endpoint);
    const clientReceived: unknown[] = [];
    client.on("message", (data) => {
      clientReceived.push(JSON.parse(data.toString("utf8")));
    });

    upstream.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "s-noopener",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t-noopener",
          type: "page",
          canAccessOpener: false,
        },
      },
    });
    upstream.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "s-iframe",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t-iframe",
          type: "iframe",
          canAccessOpener: true,
        },
      },
    });
    upstream.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "s-opener",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t-opener",
          type: "page",
          canAccessOpener: true,
        },
      },
    });
    await waitForMessages(clientReceived, 3);

    proxy.coordinator.enable();

    client.send(
      JSON.stringify({
        id: 1,
        sessionId: "s-noopener",
        method: "Runtime.runIfWaitingForDebugger",
      }),
    );
    client.send(
      JSON.stringify({
        id: 2,
        sessionId: "s-iframe",
        method: "Runtime.runIfWaitingForDebugger",
      }),
    );
    client.send(
      JSON.stringify({
        id: 3,
        sessionId: "s-opener",
        method: "Page.enable",
      }),
    );
    await waitForMessages(upstream.received, 3);
    expect(
      upstream.received.map((item) => (item as { id: number }).id),
    ).toEqual([1, 2, 3]);

    client.send(
      JSON.stringify({
        id: 4,
        sessionId: "s-opener",
        method: "Runtime.runIfWaitingForDebugger",
      }),
    );
    client.send(
      JSON.stringify({
        id: 5,
        sessionId: "s-opener",
        method: "Runtime.enable",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(upstream.received).toHaveLength(3);

    proxy.coordinator.releaseTarget("t-opener");
    await waitForMessages(upstream.received, 5);
    expect(
      upstream.received.map((item) => (item as { id: number }).id),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it("passes through immediately when targetId was already released before Runtime.runIfWaitingForDebugger arrives", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const client = await connectClient(proxy.endpoint);
    const clientReceived: unknown[] = [];
    client.on("message", (data) => {
      clientReceived.push(JSON.parse(data.toString("utf8")));
    });

    proxy.coordinator.enable();
    upstream.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "s-fast",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t-fast",
          type: "page",
          canAccessOpener: true,
        },
      },
    });
    await waitForMessages(clientReceived, 1);

    proxy.coordinator.releaseTarget("t-fast");
    client.send(
      JSON.stringify({
        id: 10,
        sessionId: "s-fast",
        method: "Runtime.runIfWaitingForDebugger",
      }),
    );
    await waitForMessages(upstream.received, 1);
    expect(upstream.received[0]).toMatchObject({ id: 10 });
  });

  it("flushes held commands cleanly on releaseAll", async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const client = await connectClient(proxy.endpoint);
    const clientReceived: unknown[] = [];
    client.on("message", (data) => {
      clientReceived.push(JSON.parse(data.toString("utf8")));
    });

    proxy.coordinator.enable();
    upstream.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "s-held",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t-held",
          type: "page",
          canAccessOpener: true,
        },
      },
    });
    await waitForMessages(clientReceived, 1);

    client.send(
      JSON.stringify({
        id: 21,
        sessionId: "s-held",
        method: "Runtime.runIfWaitingForDebugger",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(upstream.received).toHaveLength(0);

    proxy.coordinator.releaseAll();
    await waitForMessages(upstream.received, 1);
    expect(upstream.received[0]).toMatchObject({ id: 21 });
  });
});

describe("terminateCoordinatedChromiumProcess", () => {
  it("skips Windows tree kill when the launcher has already exited", async () => {
    const cleanupWindowsTree = vi.fn(async () => ({
      cleaned: true as const,
      signaled: true,
    }));
    const waitForExit = vi.fn(async () => undefined);
    await terminateCoordinatedChromiumProcess({
      pid: 4242,
      runId: "run-win-exited",
      platform: "win32",
      evidenceOwner: new ProcessOwnershipEvidenceOwner(),
      hasExited: () => true,
      waitForExit,
      cleanupWindowsTree,
    });
    expect(cleanupWindowsTree).not.toHaveBeenCalled();
    expect(waitForExit).not.toHaveBeenCalled();
  });

  it("kills a live Windows tree and throws if the launcher stays alive past waitForExit", async () => {
    let exited = false;
    const cleanupWindowsTree = vi.fn(async () => ({
      cleaned: true as const,
      signaled: true,
    }));
    const waitForExit = vi.fn(async () => undefined);
    const input = {
      pid: 5151,
      runId: "run-win-live",
      platform: "win32" as const,
      evidenceOwner: new ProcessOwnershipEvidenceOwner(),
      hasExited: () => exited,
      waitForExit,
      cleanupWindowsTree,
    };

    await expect(terminateCoordinatedChromiumProcess(input)).rejects.toThrow(
      /Timed out waiting for launched Chromium PID 5151/,
    );
    expect(cleanupWindowsTree).toHaveBeenCalledExactlyOnceWith(5151);
    expect(waitForExit).toHaveBeenCalledOnce();

    exited = true;
    await expect(
      terminateCoordinatedChromiumProcess(input),
    ).resolves.toBeUndefined();
    expect(cleanupWindowsTree).toHaveBeenCalledOnce();
  });

  it("retains POSIX token-verified group cleanup after the launcher exits", async () => {
    const cleanupPosixGroup = vi.fn(async () => ({
      cleaned: true as const,
      signaled: false,
    }));
    const evidenceOwner = new ProcessOwnershipEvidenceOwner();
    const captureBaseline = [{ pid: 100, identity: "init" }];

    await terminateCoordinatedChromiumProcess({
      pid: 6262,
      runId: "run-posix-exited",
      platform: "linux",
      evidenceOwner,
      captureBaseline,
      hasExited: () => true,
      waitForExit: async () => undefined,
      cleanupPosixGroup,
    });
    expect(cleanupPosixGroup).toHaveBeenCalledWith({
      runId: "run-posix-exited",
      leaderPid: 6262,
      processGroupId: 6262,
      expectedParentPid: process.pid,
      sweepTokenOwnedProcesses: true,
      evidenceOwner,
      captureBaseline,
    });

    cleanupPosixGroup.mockResolvedValueOnce({
      cleaned: false as const,
      reason: "token-owned descendant could not be signaled",
    } as never);
    await expect(
      terminateCoordinatedChromiumProcess({
        pid: 6262,
        runId: "run-posix-exited",
        platform: "linux",
        evidenceOwner,
        hasExited: () => true,
        waitForExit: async () => undefined,
        cleanupPosixGroup,
      }),
    ).rejects.toThrow(/token-owned descendant/);
  });
});
