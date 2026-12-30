import { listenOnLoopback } from "../../support/listenOnLoopback.js";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { WebSocket } from "ws";

import {
  CdpConnection,
  type CdpTransportEvent,
} from "../../../src/browser/CdpConnection.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../../src/domain/analysisErrorCore.js";
import { WEB_RUNTIME_LIMITS } from "../../../src/domain/webRuntime.js";
import {
  CdpMalformedReply,
  type CdpDomainWith,
} from "../../../src/browser/protocol/CdpCommands.js";
import {
  startFakeCdpBrowser,
  type FakeCdpBrowser,
} from "../../fixtures/fakeCdpBrowser.js";
import { settledCause } from "../../support/lifecycleHarness.js";
import { waitFor } from "../../support/testWait.js";

expectTypeOf<"Accessibility.getPartialAXTree">().not.toExtend<
  Parameters<CdpConnection["send"]>[0]
>();
expectTypeOf<"Runtime">().toExtend<CdpDomainWith<"enable">>();
expectTypeOf<"Accessibility">().not.toExtend<
  CdpDomainWith<"enable" | "disable">
>();
const getTargets = (connection: CdpConnection) =>
  connection.send("Target.getTargets");
expectTypeOf<Awaited<ReturnType<typeof getTargets>>>().toEqualTypeOf<{
  targetInfos: unknown[];
}>();

const selectedSession = "selected-session";
const detachedError = {
  code: -32_001,
  message: "Session with given id not found.",
};
const INVALID_REPLIES = [
  ["missing result and error", { sessionId: selectedSession }],
  [
    "both result and error",
    {
      sessionId: selectedSession,
      result: {},
      error: { code: -32_602, message: "Invalid params" },
    },
  ],
  ["detached-session error and result", { result: {}, error: detachedError }],
  [
    "malformed error",
    {
      sessionId: selectedSession,
      error: { code: "bad", message: "Invalid params" },
    },
  ],
  ["invalid result", { sessionId: selectedSession, result: [] }],
  ["missing session id", { result: {} }],
  ["invalid session id", { result: {}, sessionId: 7 }],
  ["foreign session id", { result: {}, sessionId: "foreign-session" }],
  [
    "detached-session error with a foreign session id",
    { error: detachedError, sessionId: "foreign-session" },
  ],
  [
    "unrouted detached-session message with another code",
    { error: { code: -32_602, message: detachedError.message } },
  ],
  [
    "unrouted detached-session code with another message",
    {
      error: { code: detachedError.code, message: "No session with given id" },
    },
  ],
] as const;

const browsers: FakeCdpBrowser[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(browsers.splice(0).map(async (browser) => browser.close()));
});

describe("CDP connection admission cancellation", () => {
  it("preserves an AnalysisError reason when admission is already cancelled", async () => {
    const controller = new AbortController();
    const reason = new AnalysisOutputError(
      "inspect_web_page",
      "caller supplied cancellation reason",
    );
    controller.abort(reason);

    const failure = await CdpConnection.connect(
      "ws://127.0.0.1:1/unused",
      "inspect_web_page",
      controller.signal,
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(AnalysisCancelledError);
    if (!(failure instanceof AnalysisCancelledError))
      throw new Error("Expected admission cancellation");
    expect(failure.cause).toBe(reason);
  });
});

it.each(["timeout", "error", "undefined"] as const)(
  "retains forced close errors and retries after a graceful close failure (%s)",
  async (mode) => {
    const browser = await startFakeCdpBrowser();
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
    );
    const first = mode === "error" ? new Error("close failed") : undefined;
    const second = new Error("terminate failed");
    const close = vi
      .spyOn(WebSocket.prototype, "close")
      .mockImplementationOnce(() => {
        if (mode !== "timeout") throw first;
      });
    const terminate = vi
      .spyOn(WebSocket.prototype, "terminate")
      .mockImplementationOnce(() => {
        throw second;
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const finished = vi.fn();
      const pending = settledCause(connection.close()).finally(finished);
      if (mode === "timeout") {
        await vi.advanceTimersByTimeAsync(999);
        expect(terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(terminate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const failure = await pending;
      if (mode === "timeout") expect(failure).toBe(second);
      else {
        expect(failure).toBeInstanceOf(AggregateError);
        expect(failure).toMatchObject({
          errors: [first, second],
          cause: first,
        });
      }
      expect(close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      close.mockRestore();
      terminate.mockRestore();
      vi.useRealTimers();
    }
    await connection.close();
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
  },
);

it("shares the transport close with callers reentering from disconnect listeners", async () => {
  const browser = await startFakeCdpBrowser();
  browsers.push(browser);
  const root = await CdpConnection.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
  );
  const peer = root.withOperation("list_browser_targets", 5_000);
  const joined: Promise<void>[] = [];
  for (const connection of [peer, root])
    connection.onDisconnect(() => joined.push(connection.close()));

  const closing = root.close();
  await Promise.all([closing, ...joined]);
  expect(joined).toHaveLength(2);
  for (const attempt of joined) expect(attempt).toBe(closing);
  expect(peer.isReusable()).toBe(false);
  await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
});

describe("CDP connection response correlation", () => {
  it("rejects one malformed registered reply without poisoning the connection", async () => {
    const browser = await startFakeCdpBrowser({
      commandResult: (command) =>
        command.method === "Page.getFrameTree"
          ? { frameTree: "not a tree" }
          : command.method === "Debugger.evaluateOnCallFrame"
            ? { result: { type: "boolean", value: false } }
            : undefined,
    });
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
    );
    const protocolFailures: unknown[] = [];
    connection.onProtocolFailure((error) => protocolFailures.push(error));
    try {
      const rejection = await connection
        .send("Page.getFrameTree")
        .catch((cause: unknown) => cause);
      expect(rejection).toBeInstanceOf(CdpMalformedReply);
      expect(rejection).toMatchObject({
        reason: "protocol_error",
        command: "Page.getFrameTree",
        pointer: "/frameTree",
      });
      expect(String((rejection as CdpMalformedReply).detail)).not.toContain(
        "not a tree",
      );
      await expect(
        connection.send("Debugger.evaluateOnCallFrame", {
          callFrameId: "frame-1",
          expression: "false",
          returnByValue: true,
        }),
      ).resolves.toEqual({ result: { type: "boolean", value: false } });
      expect(connection.isReusable()).toBe(true);
      expect(protocolFailures).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("correlates concurrent command responses over a real WebSocket", async () => {
    const browser = await startFakeCdpBrowser({
      hangOnMethod: "Storage.getStorageKey",
    });
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
    );
    try {
      const first = connection.send("Storage.getStorageKey", {
        frameId: "first",
      });
      const second = connection.send("Storage.getStorageKey", {
        frameId: "second",
      });
      const replies = Promise.all([first, second]);
      await waitFor(() => expect(browser.commands).toHaveLength(2));
      const [firstCommand, secondCommand] = browser.commands;
      if (firstCommand === undefined || secondCommand === undefined)
        throw new Error("Fake browser did not receive both pending commands");
      expect(firstCommand.params).toEqual({ frameId: "first" });
      expect(secondCommand.params).toEqual({ frameId: "second" });
      browser.emitRawMessage(JSON.stringify({ id: 999 }));
      browser.emitRawMessage(
        JSON.stringify({
          id: secondCommand.id,
          result: { storageKey: "second" },
        }),
      );
      browser.emitRawMessage(
        JSON.stringify({
          id: firstCommand.id,
          result: { storageKey: "first" },
        }),
      );
      await expect(replies).resolves.toEqual([
        { storageKey: "first" },
        { storageKey: "second" },
      ]);
    } finally {
      await connection.close();
    }
  });
});

it("shares one parsed event across subscribers and retains original wire size", async () => {
  const browser = await startFakeCdpBrowser();
  browsers.push(browser);
  const connection = await CdpConnection.connect(
    browser.browserWebSocketUrl,
    "inspect_web_page",
  );
  try {
    const seen: CdpTransportEvent[] = [];
    const peer: CdpTransportEvent[] = [];
    connection.onEvent((event) => seen.push(event));
    connection.onEvent((event) => peer.push(event));
    const originalMessage = String.raw` { "method" : "Network.dataReceived", "params" : {"text":"escaped quote: \" slash: \\ unicode: 雪 and \u96ea"}, "sessionId" : "session-1", "extra" : "counted from source bytes" } `;
    browser.emitRawMessage(originalMessage);
    browser.emitEvent({
      method: "Page.frameNavigated",
      params: {
        frame: {
          id: "main",
          loaderId: "loader-1",
          url: "https://app.example.test/page",
        },
      },
    });
    await waitFor(() => expect(seen).toHaveLength(2));
    const [unregistered, registered] = seen;
    expect(unregistered).toMatchObject({
      domain: "Network",
      sessionId: "session-1",
      wireBytes: Buffer.byteLength(originalMessage, "utf8"),
      registered: undefined,
    });
    expect(unregistered).not.toHaveProperty("params");
    expect(unregistered).not.toHaveProperty("method");
    expect(registered?.registered).toMatchObject({
      method: "Page.frameNavigated",
      payload: {
        url: { kind: "observed", url: "https://app.example.test/page" },
      },
    });
    expect(peer).toHaveLength(2);
    expect(peer[1]?.registered).toBe(registered?.registered);

    const failures: unknown[] = [];
    connection.onProtocolFailure((failure) => failures.push(failure));
    browser.emitRawMessage("{not-json");
    await waitFor(() => expect(failures).toHaveLength(1));
    expect(seen).toHaveLength(2);
    expect(peer).toHaveLength(2);
  } finally {
    await connection.close();
  }
});

describe("CDP command cancellation causes", () => {
  it("preserves a supplied reason when a command starts with an aborted signal", async () => {
    const browser = await startFakeCdpBrowser();
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "observe_web_session",
    );
    const controller = new AbortController();
    const reason = new Error("command was cancelled before send");
    controller.abort(reason);
    try {
      const failure = await connection
        .send("Page.enable", {}, undefined, controller.signal)
        .then(
          () => undefined,
          (cause: unknown) => cause,
        );
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      if (!(failure instanceof AnalysisCancelledError))
        throw new Error("Expected pre-send command cancellation");
      expect(failure.cause).toBe(reason);
      expect(browser.commands).toHaveLength(0);
    } finally {
      await connection.close();
    }
  });
});

describe("CDP handshake cancellation", () => {
  it("preserves handshake cancellation and closes the pending socket", async () => {
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.resume();
    });
    const address = await listenOnLoopback(server);
    const controller = new AbortController();
    const reason = new Error("cancel pending CDP handshake");
    const connecting = CdpConnection.connect(
      `ws://127.0.0.1:${String(address.port)}/target`,
      "inspect_web_page",
      controller.signal,
    );
    try {
      await waitFor(() => expect(sockets.size).toBe(1));
      controller.abort(reason);
      const failure = await connecting.then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      if (!(failure instanceof AnalysisCancelledError))
        throw new Error("Expected handshake cancellation");
      expect(failure.cause).toBe(reason);
      await waitFor(() => expect(sockets.size).toBe(0));
    } finally {
      if (sockets.size > 0) for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      );
    }
  });
});

const replyToPageEnable = async (
  browser: FakeCdpBrowser,
  connection: CdpConnection,
  sessionId: string,
  reply: Readonly<Record<string, unknown>>,
) => {
  const rejection = settledCause(connection.send("Page.enable", {}, sessionId));
  await waitFor(() => expect(browser.commands).toHaveLength(1));
  const [command] = browser.commands;
  if (command === undefined)
    throw new Error("Fake browser received no command");
  expect(command).toMatchObject({ method: "Page.enable", sessionId });
  browser.emitRawMessage(JSON.stringify({ ...reply, id: command.id }));
  return rejection;
};

describe("CDP connection command responses", () => {
  it("rejects invalid UTF-8 replies without aliasing a literal replacement character", async () => {
    const browser = await startFakeCdpBrowser({
      hangOnMethod: "Storage.getStorageKey",
    });
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "inspect_web_page",
    );
    try {
      const control = connection.send("Storage.getStorageKey");
      await waitFor(() => expect(browser.commands).toHaveLength(1));
      browser.emitRawMessage(
        Buffer.from(
          JSON.stringify({
            id: browser.commands[0]?.id,
            result: { storageKey: "�" },
          }),
        ),
      );
      await expect(control).resolves.toEqual({ storageKey: "�" });
      const rejected = settledCause(connection.send("Storage.getStorageKey"));
      await waitFor(() => expect(browser.commands).toHaveLength(2));
      browser.emitRawMessage(
        Buffer.concat([
          Buffer.from(
            `{"id":${String(browser.commands[1]?.id)},"result":{"storageKey":"`,
          ),
          Buffer.from([0xff]),
          Buffer.from('"}}'),
        ]),
      );
      expect(await rejected).toMatchObject({ reason: "protocol_error" });
      expect(connection.isReusable()).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it.each(INVALID_REPLIES)(
    "fails the connection for a correlated reply with %s",
    async (_case, reply) => {
      const browser = await startFakeCdpBrowser({
        hangOnMethod: "Page.enable",
      });
      browsers.push(browser);
      const connection = await CdpConnection.connect(
        browser.browserWebSocketUrl,
        "observe_web_session",
      );
      try {
        const failure = await replyToPageEnable(
          browser,
          connection,
          selectedSession,
          reply,
        );
        expect(failure).toMatchObject({
          _tag: "BrowserObservationError",
          reason: "protocol_error",
        });
        await expect(connection.send("Runtime.enable")).rejects.toMatchObject({
          reason: "protocol_error",
        });
      } finally {
        await connection.close();
      }
    },
  );

  it("preserves Chromium's unrouted rejection for a detached flat session", async () => {
    const browser = await startFakeCdpBrowser({ hangOnMethod: "Page.enable" });
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "capture_browser_scenario",
    );
    try {
      const failure = await replyToPageEnable(
        browser,
        connection,
        "detached-session",
        { error: detachedError },
      );
      expect(failure).toMatchObject({
        command: "Page.enable",
        code: -32_001,
        reportedMessage: "Session with given id not found.",
      });
      await expect(connection.send("Runtime.enable")).resolves.toEqual({});
    } finally {
      await connection.close();
    }
  });
});

describe("CDP connection payload budgets", () => {
  it("accepts an exact UTF-8 payload and rejects one byte more at the selected limit", async () => {
    const maxPayloadBytes = 512;
    const exactResult = cdpResultAtSize(maxPayloadBytes);
    const oversizedResult = cdpResultAtSize(maxPayloadBytes + 1);
    const results = [exactResult, oversizedResult];
    let resultIndex = 0;
    const browser = await startFakeCdpBrowser({
      commandResult: () => results[resultIndex++],
    });
    browsers.push(browser);
    let connection: CdpConnection | undefined;
    try {
      connection = await CdpConnection.connect(
        browser.browserWebSocketUrl,
        "observe_web_execution",
        undefined,
        { maxPayloadBytes },
      );
      await expect(connection.send("Storage.getStorageKey")).resolves.toEqual(
        exactResult,
      );
      await connection.close();

      connection = await CdpConnection.connect(
        browser.browserWebSocketUrl,
        "observe_web_execution",
        undefined,
        { maxPayloadBytes },
      );
      const disconnected = vi.fn();
      connection.onDisconnect(disconnected);
      const openedConnection = connection;
      const disconnectNotification = new Promise((resolve) =>
        openedConnection.onDisconnect(resolve),
      );
      await expect(connection.send("Runtime.enable")).rejects.toMatchObject({
        reason: "payload_limit",
        userMessage: expect.stringContaining("512 byte protocol budget"),
      });
      expect(await disconnectNotification).toMatchObject({
        reason: "payload_limit",
      });
      expect(disconnected).toHaveBeenCalledTimes(1);
      const lateListener = vi.fn();
      connection.onDisconnect(lateListener);
      expect(lateListener).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "payload_limit" }),
      );
      await expect(connection.send("Debugger.enable")).rejects.toMatchObject({
        reason: "payload_limit",
      });
      await connection.close();
      const afterClose = vi.fn();
      connection.onDisconnect(afterClose);
      expect(afterClose).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "payload_limit" }),
      );
      expect(disconnected).toHaveBeenCalledTimes(1);
      expect(browser.commands).toHaveLength(2);
    } finally {
      await connection?.close();
    }
  });

  it("uses the shared protocol budget by default and rejects an oversized frame header", async () => {
    const server = await startOversizedFrameServer(
      WEB_RUNTIME_LIMITS.protocolBytes + 1,
    );
    let connection: CdpConnection | undefined;
    try {
      connection = await CdpConnection.connect(server.url, "inspect_web_page");
      const disconnectNotification = new Promise((resolve) =>
        connection?.onDisconnect(resolve),
      );
      await expect(connection.send("Runtime.enable")).rejects.toMatchObject({
        reason: "payload_limit",
        userMessage: expect.stringContaining(
          `${WEB_RUNTIME_LIMITS.protocolBytes} byte protocol budget`,
        ),
      });
      expect(await disconnectNotification).toMatchObject({
        reason: "payload_limit",
      });
      await expect(connection.send("Debugger.enable")).rejects.toMatchObject({
        reason: "payload_limit",
      });
    } finally {
      await connection?.close();
      await server.close();
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0x8000_0000])(
    "rejects invalid explicit CDP payload budget %s",
    async (maxPayloadBytes) => {
      await expect(
        CdpConnection.connect(
          "ws://127.0.0.1:1/unused",
          "inspect_web_page",
          undefined,
          { maxPayloadBytes },
        ),
      ).rejects.toThrow(RangeError);
    },
  );
});

const cdpResultAtSize = (bytes: number): Readonly<Record<string, unknown>> => {
  const emptyReply = JSON.stringify({ id: 1, result: { storageKey: "" } });
  const valueBytes = bytes - Buffer.byteLength(emptyReply);
  if (valueBytes < 0)
    throw new RangeError("Requested fixture reply is too small");
  const value =
    "é".repeat(Math.floor(valueBytes / 2)) + (valueBytes % 2 === 0 ? "" : "x");
  const result = { storageKey: value };
  const reply = JSON.stringify({ id: 1, result });
  if (Buffer.byteLength(reply) !== bytes)
    throw new Error("Fixture reply did not match its requested byte length");
  return result;
};

const startOversizedFrameServer = async (payloadBytes: number) => {
  const server = createServer();
  const sockets = new Set<{ destroy(): void }>();
  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let sentOversizedHeader = false;
    socket.on("data", () => {
      if (sentOversizedHeader) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      sentOversizedHeader = true;
      const header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payloadBytes), 2);
      socket.write(header);
    });
  });
  const address = await listenOnLoopback(server);
  return {
    url: `ws://127.0.0.1:${String(address.port)}`,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      );
    },
  };
};

describe("CDP event subscriber failures", () => {
  it("routes a throwing event listener to the connection's sessions as a protocol failure", async () => {
    const browser = await startFakeCdpBrowser({
      hangOnMethod: "Storage.getStorageKey",
    });
    browsers.push(browser);
    const connection = await CdpConnection.connect(
      browser.browserWebSocketUrl,
      "observe_web_session",
    );
    try {
      const listenerFailure = new Error("listener rejected a malformed event");
      const later = vi.fn();
      connection.onEvent(() => {
        throw listenerFailure;
      });
      connection.onEvent(later);
      const protocolFailures: unknown[] = [];
      connection.onProtocolFailure((error) => protocolFailures.push(error));
      const pending = settledCause(connection.send("Storage.getStorageKey"));
      await waitFor(() => expect(browser.commands).toHaveLength(1));
      browser.emitEvent({ method: "Target.targetCreated", params: {} });

      const failure = await pending;
      expect(failure).toMatchObject({
        _tag: "BrowserObservationError",
        reason: "protocol_error",
        cause: listenerFailure,
      });
      expect(protocolFailures).toEqual([
        expect.objectContaining({
          reason: "protocol_error",
          cause: listenerFailure,
        }),
      ]);
      await expect(connection.send("Page.enable")).rejects.toMatchObject({
        reason: "protocol_error",
        cause: listenerFailure,
      });
      expect(later).not.toHaveBeenCalled();
      expect(connection.isReusable()).toBe(false);
      connection.beginCleanupGrace(1_000);
      await expect(connection.send("Page.enable")).resolves.toEqual({});

      const cleanup = settledCause(connection.send("Storage.getStorageKey"));
      await waitFor(() => expect(browser.commands).toHaveLength(3));
      browser.emitRawMessage('{"id":0}');
      expect(await cleanup).toMatchObject({
        reason: "protocol_error",
        cause: listenerFailure,
      });
      await expect(connection.send("Page.disable")).rejects.toMatchObject({
        reason: "protocol_error",
        cause: listenerFailure,
      });
      expect(protocolFailures).toHaveLength(1);
      expect(browser.commands).toHaveLength(3);
    } finally {
      await connection.close();
    }
  });
});
