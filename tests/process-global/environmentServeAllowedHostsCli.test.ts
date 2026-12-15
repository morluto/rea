import { expect, it, vi } from "vitest";

import { createCli } from "../../src/cli.js";
import type {
  ServeEnvironmentOptions,
  ServedEnvironment,
} from "../../src/server/environment/serveEnvironment.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { writeEnvironmentServeFiles } from "../fixtures/environmentServe.js";
import { phaseArrival } from "../support/lifecycleHarness.js";

const control = vi.hoisted(() => ({
  options: undefined as ServeEnvironmentOptions | undefined,
  served: undefined as ServedEnvironment | undefined,
  ready: undefined as (() => void) | undefined,
}));

// Observe the options the command hands to the listener, and let the test know
// when the listener is serving rather than guessing at a delay.
vi.mock(
  "../../src/server/environment/serveEnvironment.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/server/environment/serveEnvironment.js")
      >();
    return {
      ...actual,
      serveEnvironment: async (
        ...args: Parameters<typeof actual.serveEnvironment>
      ) => {
        control.options = args[0];
        const started = await actual.serveEnvironment(...args);
        if (!started.ok) return started;
        control.served = started.value;
        control.ready?.();
        return started;
      },
    };
  },
);

// Read asynchronous mock observations through their declared owner contracts;
// assignments inside imported callbacks are not visible to local control flow.
const observedOptions = (): ServeEnvironmentOptions | undefined =>
  control.options;
const observedServed = (): ServedEnvironment | undefined => control.served;

it("prefers --allowed-hosts over MCP_ALLOWED_HOSTS for a non-loopback bind", async () => {
  const files = await writeEnvironmentServeFiles(
    await createTestTempDirectory("rea-serve-allowed-hosts-"),
  );
  const originalExitCode = process.exitCode;
  const originalListeners = new Set(process.listeners("SIGINT"));
  const ownedInterruptListeners = () =>
    process
      .listeners("SIGINT")
      .filter((listener) => !originalListeners.has(listener));
  const startup = phaseArrival();
  control.ready = () => startup.arrive();
  control.options = undefined;
  control.served = undefined;
  let stdout = "";
  const pending = createCli({ REA_LOG_LEVEL: "silent" }).serve(
    [
      "environment-serve",
      files.manifestPath,
      "--evidence",
      files.capturePath,
      "--host",
      "0.0.0.0",
      "--allowed-hosts",
      "flag.example",
      "--port",
      "0",
      "--json",
    ],
    {
      // A different declared name in the environment must not win over the flag.
      env: { MCP_ALLOWED_HOSTS: "environment.example" },
      exit: () => {},
      stdout: (text) => {
        stdout += text;
      },
    },
  );
  try {
    await startup.reached(pending, "environment CLI startup");
    // The listener received the flag's list, so the bind was admitted with the
    // names the caller typed rather than the ones the environment declared.
    expect(observedOptions()?.allowedHosts).toEqual(["flag.example"]);
    const served = observedServed();
    if (served === undefined) throw new Error("Environment was not admitted");
    expect(served.url).toContain("flag.example");

    const listeners = ownedInterruptListeners();
    expect(listeners).toHaveLength(1);
    listeners[0]?.call(process, "SIGINT");

    await pending;
    expect(process.exitCode).toBe(130);
    expect(JSON.parse(stdout)).toMatchObject({
      status: "stopped",
      url: served.url,
    });
  } finally {
    try {
      for (const listener of ownedInterruptListeners())
        listener.call(process, "SIGINT");
      await pending.catch(() => undefined);
      await observedServed()?.close();
    } finally {
      control.ready = undefined;
      control.options = undefined;
      control.served = undefined;
      process.exitCode = originalExitCode;
    }
  }
});
