import { createDeferred } from "../../tests/fixtures/deferred.js";
import { listenOnLoopback } from "../../tests/support/listenOnLoopback.js";
import { testWaitDeadline } from "../../tests/support/testWait.js";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProcessOwnershipEvidenceOwner } from "../process/ProcessOwnershipEvidence.js";
import {
  createCoordinatedClose,
  createPlaywrightScenarioStartupProxy,
  parseDevToolsActivePort,
  terminateCoordinatedChromiumProcess,
  type PlaywrightScenarioStartupProxy,
} from "./PlaywrightScenarioStartupProxy.js";

const observeFrames = (socket: WebSocket) => {
  const received: WebSocket.RawData[] = [];
  socket.on("message", (data) => {
    received.push(data);
  });
  return {
    socket,
    send(message: object): Buffer {
      const text = JSON.stringify(message);
      socket.send(text);
      return Buffer.from(text);
    },
    async expectReceived(...expected: Buffer[]): Promise<void> {
      const signal = AbortSignal.timeout(testWaitDeadline());
      while (received.length < expected.length)
        await once(socket, "message", { signal });
      expect(received).toStrictEqual(expected);
    },
  };
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

const startFakeUpstream = async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const connected = createDeferred<ReturnType<typeof observeFrames>>();
  wss.on("connection", (socket) => connected.resolve(observeFrames(socket)));

  const addr = await listenOnLoopback(server);
  const wsUrl = `ws://127.0.0.1:${String(addr.port)}/devtools/browser/fake`;

  const close = async (): Promise<void> => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return { wsUrl, connected: connected.promise };
};

const connectClient = async (endpoint: string) => {
  const socket = new WebSocket(endpoint);
  await once(socket, "open");
  cleanups.push(async () => {
    socket.terminate();
  });
  return observeFrames(socket);
};

const attachment = (
  sessionId: string,
  targetId: string,
  type: "page" | "iframe",
  canAccessOpener: boolean,
) => ({
  method: "Target.attachedToTarget",
  params: {
    sessionId,
    waitingForDebugger: true,
    targetInfo: { targetId, type, canAccessOpener },
  },
});
const resume = (id: number, sessionId: string) => ({
  id,
  sessionId,
  method: "Runtime.runIfWaitingForDebugger",
});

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

  const openBridge = async () => {
    const upstream = await startFakeUpstream();
    const proxy = await startProxy(upstream.wsUrl);
    const client = await connectClient(proxy.endpoint);
    return { proxy, client, upstream: await upstream.connected };
  };

  it("holds Runtime.runIfWaitingForDebugger and subsequent session messages only for enabled canAccessOpener page targets", async () => {
    const { proxy, client, upstream } = await openBridge();
    const noOpener = upstream.send(
      attachment("s-noopener", "t-noopener", "page", false),
    );
    const iframe = upstream.send(
      attachment("s-iframe", "t-iframe", "iframe", true),
    );
    const opener = upstream.send(
      attachment("s-opener", "t-opener", "page", true),
    );
    await client.expectReceived(noOpener, iframe, opener);
    proxy.coordinator.enable();

    const first = client.send(resume(1, "s-noopener"));
    const second = client.send(resume(2, "s-iframe"));
    const enable = client.send({
      id: 3,
      sessionId: "s-opener",
      method: "Page.enable",
    });
    await upstream.expectReceived(first, second, enable);

    const held = client.send(resume(4, "s-opener"));
    const runtime = client.send({
      id: 5,
      sessionId: "s-opener",
      method: "Runtime.enable",
    });
    const lifecycle = client.send({
      id: 7,
      sessionId: "s-opener",
      method: "Page.setLifecycleEventsEnabled",
      params: { enabled: true },
    });
    const version = client.send({ id: 6, method: "Browser.getVersion" });
    await upstream.expectReceived(first, second, enable, version);

    proxy.coordinator.releaseTarget("t-opener");
    await upstream.expectReceived(
      first,
      second,
      enable,
      version,
      held,
      runtime,
      lifecycle,
    );
  });

  it("passes through immediately when targetId was already released before Runtime.runIfWaitingForDebugger arrives", async () => {
    const { proxy, client, upstream } = await openBridge();
    proxy.coordinator.enable();
    await client.expectReceived(
      upstream.send(attachment("s-fast", "t-fast", "page", true)),
    );
    proxy.coordinator.releaseTarget("t-fast");
    await upstream.expectReceived(client.send(resume(10, "s-fast")));
  });

  it.each([false, true])(
    "shares shutdown until sockets close (first termination fails: %s)",
    async (refused) => {
      const upstream = await startFakeUpstream();
      const proxy = await startProxy(upstream.wsUrl);
      const client = await connectClient(proxy.endpoint);
      const version = client.send({ id: 1, method: "Browser.getVersion" });
      await (await upstream.connected).expectReceived(version);

      if (refused) {
        const failure = new Error("termination failed");
        const terminate = vi
          .spyOn(WebSocket.prototype, "terminate")
          .mockImplementationOnce(() => {
            throw failure;
          });
        try {
          const outcomes = await Promise.allSettled([
            proxy.close(),
            proxy.close(),
          ]);
          const refusal = { status: "rejected", reason: failure };
          expect(outcomes).toEqual([refusal, refusal]);
          expect(terminate).toHaveBeenCalledOnce();
        } finally {
          terminate.mockRestore();
        }
      }

      const closed = once(client.socket, "close");
      const first = proxy.close();
      const joined = proxy.close();
      await Promise.all([first, joined, closed]);
      expect(joined).toBe(first);
      expect(client.socket.readyState).toBe(WebSocket.CLOSED);
    },
  );

  it.each([true, false])(
    "releases live target sessions in hold order (selective release: %s)",
    async (selective) => {
      const { proxy, client, upstream } = await openBridge();
      proxy.coordinator.enable();
      const a = upstream.send(attachment("a", "popup", "page", true));
      const b = upstream.send(attachment("b", "other", "page", true));
      const c = upstream.send(attachment("c", "popup", "page", true));
      const d = upstream.send(attachment("d", "popup", "page", true));
      await client.expectReceived(a, b, c, d);

      const first = client.send(resume(1, "d"));
      const other = client.send(resume(2, "b"));
      client.send(resume(3, "c"));
      const last = client.send(resume(4, "a"));
      const before = client.send({ id: 5, method: "Browser.getVersion" });
      await upstream.expectReceived(before);

      const detached = upstream.send({
        method: "Target.detachedFromTarget",
        params: { sessionId: "c" },
      });
      await client.expectReceived(a, b, c, d, detached);
      if (selective) {
        proxy.coordinator.releaseTarget("popup");
        await upstream.expectReceived(before, first, last);
      }
      proxy.coordinator.releaseAll();
      const after = client.send({ id: 6, method: "Browser.getVersion" });
      await upstream.expectReceived(before, first, last, other, after);
    },
  );

  it("discards held commands when shutdown needs a retry", async () => {
    const { proxy, client, upstream } = await openBridge();
    proxy.coordinator.enable();
    await client.expectReceived(
      upstream.send(attachment("held", "popup", "page", true)),
    );
    client.send(resume(1, "held"));
    client.send({ id: 2, sessionId: "held", method: "Page.enable" });
    const version = client.send({ id: 3, method: "Browser.getVersion" });
    await upstream.expectReceived(version);

    const refusal = new Error("termination failed");
    const terminate = vi
      .spyOn(WebSocket.prototype, "terminate")
      .mockImplementationOnce(() => {
        throw refusal;
      });
    const send = vi.spyOn(WebSocket.prototype, "send");
    try {
      await expect(proxy.close()).rejects.toBe(refusal);
      proxy.coordinator.releaseAll();
      proxy.coordinator.releaseTarget("popup");
      const closed = once(client.socket, "close");
      await Promise.all([proxy.close(), closed]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      terminate.mockRestore();
    }
  });

  it("flushes held commands cleanly on releaseAll", async () => {
    const { proxy, client, upstream } = await openBridge();
    proxy.coordinator.enable();
    await client.expectReceived(
      upstream.send(attachment("s-held", "t-held", "page", true)),
    );

    const held = client.send(resume(21, "s-held"));
    const version = client.send({ id: 22, method: "Browser.getVersion" });
    await upstream.expectReceived(version);
    proxy.coordinator.releaseAll();
    await upstream.expectReceived(version, held);
  });
});

it("shares coordinated shutdown and retries only the failed steps in order", async () => {
  const proxy = vi.fn(async () => undefined).mockRejectedValueOnce(undefined);
  const failure = new Error("process still running");
  const processClose = vi
    .fn(async () => undefined)
    .mockRejectedValueOnce(failure);
  const close = createCoordinatedClose("stop failed", proxy, processClose);

  const first = close();
  expect(close()).toBe(first);
  await expect(first).rejects.toMatchObject({
    message: "stop failed",
    errors: [undefined, failure],
  });
  expect(proxy).toHaveBeenCalledBefore(processClose);

  proxy.mockRejectedValueOnce(undefined);
  await expect(close()).rejects.toBeUndefined();
  expect(processClose).toHaveBeenCalledTimes(2);
  await close();
  await close();
  expect(proxy).toHaveBeenCalledTimes(3);
  expect(processClose).toHaveBeenCalledTimes(2);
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
