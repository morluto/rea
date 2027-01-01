import { afterAll, expect, it, vi } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createDeferred } from "../../fixtures/deferred.js";
import { createBrowserObservationProvider } from "../../../src/composition/browserObservation.js";
import { createJavaScriptRuntimeObservationProvider } from "../../../src/composition/javascriptRuntimeObservation.js";
import { run } from "../../../src/main.js";
import { MCP_SHUTDOWN_FAILED } from "../../../src/main/messages.js";
import { createServer } from "../../../src/server/createServer.js";

mkdirSync(".cache", { recursive: true });
const root = mkdtempSync(resolve(".cache/optional-provider-shutdown-"));
const environment = {
  HOME: `${root}/home`,
  XDG_CONFIG_HOME: `${root}/config`,
  XDG_CACHE_HOME: `${root}/cache`,
  REA_LOG_LEVEL: "silent",
};
for (const path of [
  environment.HOME,
  environment.XDG_CONFIG_HOME,
  environment.XDG_CACHE_HOME,
])
  mkdirSync(path);
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("refuses eager server publication after the shutdown snapshot and completed close", async () => {
  const transportClose = phaseGate();
  const acquired: ReturnType<typeof createServer>[] = [];
  let publish: (() => unknown) | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  let transportCloses = 0;
  try {
    expect(
      await run({
        env: environment,
        loadOptionalProviders: async () => ({}),
        createServer: (source, options) => {
          const server = createServer(source, options);
          acquired.push(server);
          return server;
        },
        serve: (factory) => {
          publish = () => factory({ era: "legacy" });
          publish();
          return {
            close: async () => {
              transportCloses++;
              await transportClose.hold();
            },
          };
        },
        captureShutdown: (close) => {
          shutdown = close;
        },
        registerShutdown: () => () => {},
        writeStderr: () => {},
        setExitCode: () => {},
      }),
    ).toBe(0);
    if (shutdown === undefined || publish === undefined)
      throw new Error("Runtime ownership hooks were not installed");
    closing = shutdown();
    await transportClose.reached(closing, "transport close");
    expect(publish).toThrow("MCP connection is closed");
    transportClose.release();
    await closing;
    expect(publish).toThrow("MCP connection is closed");
    await shutdown();
    expect(transportCloses).toBe(1);
    expect(acquired).toHaveLength(1);
  } finally {
    transportClose.release();
    await closing;
    await shutdown?.();
    for (const server of acquired) await server.close();
  }
});

it("retries failed process-owned optional cleanup without reclosing completed peers", async () => {
  const runtime = createJavaScriptRuntimeObservationProvider({});
  const browser = createBrowserObservationProvider();
  const closeRuntime = runtime.close?.bind(runtime);
  const runtimeClose = vi.spyOn(runtime, "close");
  const browserClose = vi.spyOn(browser, "close");
  if (closeRuntime === undefined) throw new Error("Runtime close hook missing");
  const runtimeFailure = new Error("controlled runtime cleanup failure");
  runtimeClose.mockImplementation(async () => {
    if (runtimeClose.mock.calls.length === 1) throw runtimeFailure;
    await closeRuntime();
  });

  const callerOwnedSession = createTestBinarySession(() => {
    throw new Error("No analysis target is allowed in this lifecycle test");
  });
  const callerOwnedServer = createServer(
    { kind: "session", session: callerOwnedSession },
    {
      environment,
      javascriptRuntimeObservation: runtime,
      optionalObservationProviderOwner: "caller",
    },
  );
  try {
    await callerOwnedServer.close();
    expect(runtimeClose).not.toHaveBeenCalled();
  } finally {
    const closed = await callerOwnedSession.close();
    if (!closed.ok) throw closed.error;
  }

  let shutdown: (() => void) | undefined;
  let settleShutdown: (() => Promise<void>) | undefined;
  let servers = 0;
  let transportCloses = 0;
  let unregisterCalls = 0;
  const unregistered = createDeferred<void>();
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  const optionalProviderLoadFailures = {
    browserScenarioCapture: {
      providerId: "playwright-browser-scenario",
      reason: "controlled optional provider load failure",
    },
  };

  try {
    const result = await run({
      env: environment,
      loadOptionalProviders: async () => ({
        browserObservation: browser,
        javascriptRuntimeObservation: runtime,
        optionalProviderLoadFailures,
      }),
      createServer: (source, options) => {
        expect(options?.optionalObservationProviderOwner).toBe("caller");
        expect(options?.javascriptRuntimeObservation).toBe(runtime);
        expect(options?.optionalProviderLoadFailures).toBe(
          optionalProviderLoadFailures,
        );
        servers += 1;
        return createServer(source, options);
      },
      serve: (factory) => {
        const server = factory({ era: "legacy" });
        return {
          close: async () => {
            transportCloses += 1;
            await (await server).close();
          },
        };
      },
      captureShutdown: (close) => {
        settleShutdown = close;
      },
      registerShutdown: (handler) => {
        shutdown = handler;
        return () => {
          unregisterCalls += 1;
          unregistered.resolve();
        };
      },
      writeStderr: (text) => stderr.push(text),
      setExitCode: (code) => exitCodes.push(code),
    });
    expect(result).toBe(0);
    if (shutdown === undefined || settleShutdown === undefined)
      throw new Error("Shutdown ownership hooks were not installed");

    shutdown();
    await expect(settleShutdown()).rejects.toMatchObject({
      errors: [runtimeFailure],
    });
    expect(runtimeClose).toHaveBeenCalledTimes(1);
    expect(exitCodes).toEqual([1]);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(transportCloses).toBe(1);
    expect(servers).toBe(1);
    expect(unregisterCalls).toBe(0);

    shutdown();
    await unregistered.promise;
    expect(unregisterCalls).toBe(1);

    expect(runtimeClose).toHaveBeenCalledTimes(2);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(transportCloses).toBe(1);
    expect(exitCodes).toEqual([1]);
    expect(stderr).toContain(`${MCP_SHUTDOWN_FAILED}\n`);
  } finally {
    runtimeClose.mockRestore();
    browserClose.mockRestore();
    await runtime.close?.();
    await browser.close?.();
  }
});
