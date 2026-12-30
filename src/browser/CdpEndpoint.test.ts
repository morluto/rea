import { listenOnLoopback } from "../../tests/support/listenOnLoopback.js";
import { createServer, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import type { Socket } from "node:net";

import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { WEB_RUNTIME_LIMITS } from "../domain/webRuntime.js";

import { afterEach, describe, expect, it } from "vitest";

import {
  discoverCdpBrowserSocket,
  discoverCdpEndpoint,
  readCdpJson,
  withCdpDiscoveryDeadline,
} from "./CdpEndpoint.js";
import { fakeCdpSend } from "../../tests/fixtures/fakeCdpSend.js";

const servers: Server[] = [];

const listen = async (
  handler: RequestListener,
): Promise<{ readonly server: Server; readonly endpoint: string }> => {
  const server = createServer(handler);
  servers.push(server);
  const address = await listenOnLoopback(server);
  return {
    server,
    endpoint: `http://127.0.0.1:${String(address.port)}`,
  };
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      if (server.listening) {
        server.close();
        await once(server, "close");
      }
    }),
  );
});

it("retains usable CDP sibling identities and reports malformed optional discovery metadata", async () => {
  const { endpoint } = await listen((request, response) => {
    const port = new URL(endpoint).port;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/json/version"
          ? {
              Browser: "Chrome/fixture",
              "Protocol-Version": "1.3",
              "User-Agent": "fixture",
              "V8-Version": "fixture",
              "WebKit-Version": "fixture",
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fixture`,
            }
          : [
              {
                id: "malformed-attachment",
                type: "page",
                url: "https://example.test/a",
                attached: "unknown",
              },
              {
                id: "selected",
                type: "page",
                url: "https://example.test/b",
                attached: false,
                webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/selected`,
              },
              { id: 1, type: "page", url: "https://example.test/invalid" },
              {
                id: "invalid-socket",
                type: "page",
                url: "https://example.test/c",
                attached: null,
                webSocketDebuggerUrl: 1,
              },
              {
                id: "worker",
                type: "worker",
                url: "https://example.test/worker",
                attached: true,
              },
            ],
      ),
    );
  });
  const discovery = await discoverCdpEndpoint(endpoint, "list_browser_targets");
  expect(discovery.targets.map(({ id }) => id)).toEqual([
    "malformed-attachment",
    "selected",
    "invalid-socket",
    "worker",
  ]);
  expect(discovery.targets[0]?.attached).toBeNull();
  expect(discovery.targets[1]?.webSocket).toMatchObject({
    scope: "page",
    targetId: "selected",
  });
  expect(discovery.targets[2]?.webSocket).toBeUndefined();
  expect(discovery.targets[3]?.attached).toBe(true);
  expect(discovery.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining(
        'target malformed-attachment reported malformed attached metadata "unknown"',
      ),
      expect.stringContaining(
        "row 2 was excluded because its target identity is malformed",
      ),
    ]),
  );
});

it("reads the next discovery document when the peer resets a reused connection", async () => {
  const retired = new WeakSet<Socket>();
  const { endpoint } = await listen((request, response) => {
    if (retired.has(request.socket)) {
      request.socket.destroy();
      return;
    }
    retired.add(request.socket);
    response.end(JSON.stringify(request.url));
  });
  const read = (path: string) =>
    readCdpJson(new URL(path, endpoint), "inspect_web_page");
  await expect(read("/json/list")).resolves.toBe("/json/list");
  await expect(read("/json/version")).resolves.toBe("/json/version");
});

describe("CDP discovery cancellation ownership", () => {
  it("preserves the exact reason for a pre-aborted discovery request", async () => {
    let requests = 0;
    const { endpoint } = await listen((_request, response) => {
      requests += 1;
      response.end("{}");
    });
    const reason = { _tag: "caller-stop" };
    const controller = new AbortController();
    controller.abort(reason);

    const failure = await readCdpJson(
      new URL("/json/version", endpoint),
      "inspect_web_page",
      controller.signal,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AnalysisCancelledError);
    expect((failure as AnalysisCancelledError).cause).toBe(reason);
    expect(requests).toBe(0);
  });

  it("keeps typed and plain discovery failures produced before a caller abort", async () => {
    const failures = [
      new BrowserObservationError("inspect_web_page", "protocol_error"),
      new Error("socket failed before cancellation"),
    ];
    for (const primary of failures) {
      const controller = new AbortController();
      const pending = withCdpDiscoveryDeadline(
        "inspect_web_page",
        controller.signal,
        () => Promise.reject(primary),
        100,
      ).catch((error: unknown) => error);
      controller.abort(new Error("later caller cancellation"));
      expect(await pending).toBe(primary);
    }
  });

  it("normalizes a typed cancellation caused by its own deadline to timeout", async () => {
    const failure = await withCdpDiscoveryDeadline(
      "inspect_web_page",
      undefined,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () =>
              reject(
                new AnalysisCancelledError("inspect_web_page", {
                  cause: signal.reason,
                }),
              ),
            { once: true },
          );
        }),
      1,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserObservationError);
    expect(failure).toMatchObject({ reason: "timeout" });
  });

  it("treats the caller's AnalysisError abort reason as cancellation when caller wins first", async () => {
    const reason = new BrowserObservationError(
      "inspect_web_page",
      "protocol_error",
    );
    const controller = new AbortController();
    const failure = await withCdpDiscoveryDeadline(
      "inspect_web_page",
      controller.signal,
      async () => {
        controller.abort(reason);
        throw reason;
      },
      0,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AnalysisCancelledError);
    expect((failure as AnalysisCancelledError).cause).toBe(reason);
  });

  it("keeps a deadline rejection when the caller aborts only after timeout", async () => {
    const controller = new AbortController();
    const failure = await withCdpDiscoveryDeadline(
      "inspect_web_page",
      controller.signal,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              controller.abort(new Error("caller stopped after timeout"));
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      0,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserObservationError);
    expect(failure).toMatchObject({ reason: "timeout" });
  });
});

it("names the browser-socket message budget when that discovery deadline expires", async () => {
  const failure = await withCdpDiscoveryDeadline(
    "list_browser_targets",
    undefined,
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    1,
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(BrowserObservationError);
  if (!(failure instanceof BrowserObservationError)) return;
  expect(failure.userMessage).toContain(
    `${String(WEB_RUNTIME_LIMITS.protocolBytes)}-byte browser-socket message budget`,
  );
  expect(failure.userMessage).not.toContain(
    "8388608-byte discovery document budget",
  );
});

it("names the HTTP discovery document budget when that response deadline expires", async () => {
  const { endpoint } = await listen(() => undefined);
  const failure = await readCdpJson(
    new URL(endpoint),
    "list_browser_targets",
    undefined,
    { bytes: 8 * 1024 * 1024, timeoutMs: 20 },
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(BrowserObservationError);
  if (!(failure instanceof BrowserObservationError)) return;
  expect(failure.userMessage).toContain(
    "8388608-byte discovery document budget",
  );
  expect(failure.userMessage).toContain("20 ms");
  expect(failure.userMessage).not.toContain(
    `${String(WEB_RUNTIME_LIMITS.protocolBytes)}-byte browser-socket message budget`,
  );
});

it("preserves an independent typed cancellation when the discovery deadline also expires", async () => {
  const primary = new AnalysisCancelledError("inspect_web_page", {
    cause: "independent cancellation",
  });
  const failure = await withCdpDiscoveryDeadline(
    "inspect_web_page",
    undefined,
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(primary), { once: true });
      }),
    1,
  ).catch((cause: unknown) => cause);
  expect(failure).toBe(primary);
});

it("forwards caller cancellation to active discovery work", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const pending = withCdpDiscoveryDeadline(
    "observe_web_session",
    caller.signal,
    async (active) => {
      caller.abort(reason);
      active.throwIfAborted();
      return "late";
    },
    1000,
  );
  await expect(pending).rejects.toMatchObject({ cause: reason });
});

it("honors a stopped caller abort during the HTTP discovery response", async () => {
  const caller = new AbortController();
  const reason = new Error("cancelled HTTP discovery");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const { endpoint } = await listen((_request, response) => {
    caller.abort(reason);
    response.end(JSON.stringify({ observed: true }));
  });
  await expect(
    readCdpJson(new URL(endpoint), "observe_web_session", caller.signal),
  ).rejects.toMatchObject({ cause: reason });
});

it.each([
  [
    "https://user:secret@allowed.test/private",
    "Page - https://allowed.test/private",
  ],
  ["//user:secret@allowed.test/private", "Page - //allowed.test/private"],
])(
  "redacts credentials from same-origin URL aliases in browser-socket target titles (%s)",
  async (alias, expected) => {
    const discovery = await discoverCdpBrowserSocket(
      {
        send: fakeCdpSend((method) =>
          method === "Browser.getVersion"
            ? {
                protocolVersion: "1.3",
                product: "Chrome/fixture",
                revision: "fixture",
                userAgent: "fixture",
                jsVersion: "fixture",
              }
            : {
                targetInfos: [
                  {
                    targetId: "selected",
                    type: "page",
                    title: `Page - ${alias}`,
                    url: "https://allowed.test/private",
                  },
                ],
              },
        ),
      },
      "ws://127.0.0.1:9222/devtools/browser/fixture",
      "list_browser_targets",
    );
    expect(discovery.targets[0]?.title).toBe(expected);
    expect(JSON.stringify(discovery)).not.toContain("secret");
  },
);
