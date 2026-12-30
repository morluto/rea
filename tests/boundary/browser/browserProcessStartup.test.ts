import { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, vi } from "vitest";

import { ProviderStartupDeadline } from "../../../src/process/ProviderDeadline.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { waitFor } from "../../support/testWait.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  processTest as it,
  waitForExit,
} from "../../support/process/processFixture.js";

import {
  BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS,
  BrowserStartupError,
  waitForBrowserDevtoolsPort,
} from "../../../scripts/lib/browser-process-startup.mjs";
import { assertOrdinaryWindowsVerifierCaller } from "../../../scripts/lib/windows-ordinary-user-verifier.mjs";

describe("browser process startup", () => {
  it("requires a positively observed ordinary Windows verifier caller", () => {
    expect(() =>
      assertOrdinaryWindowsVerifierCaller({
        administrator: false,
        elevated: false,
        integrityLevel: 8192,
      }),
    ).not.toThrow();

    for (const token of [
      { administrator: true, elevated: false },
      { administrator: false, elevated: true },
      { administrator: false },
      { administrator: false, elevated: null },
      null,
    ]) {
      expect(() => assertOrdinaryWindowsVerifierCaller(token)).toThrow(
        /ordinary, non-elevated user token/u,
      );
    }
  });

  it.for(["missing", "partial"] as const)(
    "waits for the child to finish publishing a %s DevTools port file",
    async (initial, { processes }) => {
      const portPath = join(await temporaryRoot(), "DevToolsActivePort");
      if (initial === "partial") await writeFile(portPath, "431");
      const child = processes.spawn(process.execPath, [
        "-e",
        'process.stdin.on("data", () => require("node:fs").writeFileSync(process.argv[1], "43117\\n/browser"))',
        portPath,
      ]);
      const poll = vi.spyOn(ProviderStartupDeadline.prototype, "wait");
      try {
        const port = observeOutcome(
          waitForBrowserDevtoolsPort({
            child,
            executable: process.execPath,
            activePortPath: portPath,
            stderr: () => "",
            timeoutMs: 1_000,
            pollIntervalMs: 5,
          }),
        );
        await waitFor(() => expect(poll).toHaveBeenCalled());
        child.stdin.write("publish");
        expect(await port).toEqual({ ok: true, value: 43_117 });
      } finally {
        poll.mockRestore();
        child.kill("SIGKILL");
        expect(await waitForExit(child, 5_000)).toBe(true);
      }
    },
  );

  it("classifies signal termination instead of timing out", async ({
    processes,
  }) => {
    const root = await temporaryRoot();
    const child = processes.spawn(process.execPath, [
      "-e",
      "process.stdin.resume()",
    ]);
    await once(child, "spawn");
    const pending = waitForBrowserDevtoolsPort({
      child,
      executable: process.execPath,
      activePortPath: join(root, "DevToolsActivePort"),
      stderr: () => "signal fixture",
      timeoutMs: 1_000,
      pollIntervalMs: 5,
    }).catch((cause: unknown) => cause);
    expect(child.kill("SIGTERM")).toBe(true);
    const failure = await pending;

    expect(failure).toBeInstanceOf(BrowserStartupError);
    expect(failure).toMatchObject({
      failure: "signalled",
      exitCode: null,
      signalCode: "SIGTERM",
      stderr: "signal fixture",
    });
  });
});

describe("DevToolsActivePort", () => {
  it("checks only the first DevTools port line and accepts CRLF", async () => {
    const activePortPath = join(await temporaryRoot(), "DevToolsActivePort");
    const readPort = async (contents: string) => {
      await writeFile(activePortPath, contents);
      return waitForBrowserDevtoolsPort({
        child: new ChildProcess(),
        executable: process.execPath,
        activePortPath,
        stderr: () => "",
        timeoutMs: 100,
        pollIntervalMs: 5,
      });
    };
    const line = "43117\r\n";
    for (let end = 1; end < line.length; end++)
      await expect(readPort(line.slice(0, end))).rejects.toMatchObject({
        failure: "timeout",
      });
    await expect(readPort(line)).resolves.toBe(43117);
    for (const contents of [
      "1e3\n/browser",
      "\n9222\n/browser",
      "0\n",
      "65536\n",
    ])
      await expect(readPort(contents)).rejects.toMatchObject({
        failure: "timeout",
      });
    await expect(readPort("9222\r\n/browser")).resolves.toBe(9222);
  });

  it("reports a directory in place of the port file and removes child listeners", async () => {
    const child = new ChildProcess();
    const before = [child.listenerCount("exit"), child.listenerCount("error")];
    await expect(
      waitForBrowserDevtoolsPort({
        child,
        executable: process.execPath,
        activePortPath: await temporaryRoot(),
        stderr: () => "",
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "EISDIR" });
    expect([child.listenerCount("exit"), child.listenerCount("error")]).toEqual(
      before,
    );
  });
});

describe("browser startup outcomes", () => {
  it.each(
    (["running", "paused"] as const).flatMap((timers) =>
      [49, 50, 51].map((elapsed) => ({ timers, elapsed })),
    ),
  )(
    "settles a valid port read at $elapsed ms with timers $timers",
    async ({ elapsed, timers }) => {
      const activePortPath = join(await temporaryRoot(), "DevToolsActivePort");
      await writeFile(activePortPath, "43117\n/devtools/browser/fixture");
      const child = new ChildProcess();
      const timeoutMs = 50;
      vi.useFakeTimers({
        toFake: ["performance", "setTimeout", "clearTimeout"],
      });
      const clock = vi.spyOn(performance, "now");
      try {
        const pending = waitForBrowserDevtoolsPort({
          child,
          executable: process.execPath,
          activePortPath,
          stderr: () => "pending read",
          timeoutMs,
        });
        if (timers === "running") vi.advanceTimersByTime(elapsed);
        else clock.mockReturnValue(elapsed);
        if (elapsed < timeoutMs) await expect(pending).resolves.toBe(43117);
        else
          await expect(pending).rejects.toMatchObject({
            failure: "timeout",
            startupTimeoutMs: timeoutMs,
            stderr: "pending read",
          });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        clock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each(["connected", "already disconnected", "disconnecting"] as const)(
    "observes a %s Playwright browser while reading its port",
    async (state) => {
      const activePortPath = join(await temporaryRoot(), "DevToolsActivePort");
      await writeFile(activePortPath, "43117\n/devtools/browser/fixture");
      const browser = Object.assign(new EventEmitter(), {
        isConnected: () => state !== "already disconnected",
      });
      const pending = waitForBrowserDevtoolsPort({
        browser,
        executable: process.execPath,
        activePortPath,
      });
      if (state === "disconnecting") browser.emit("disconnected");
      if (state === "connected") await expect(pending).resolves.toBe(43117);
      else
        await expect(pending).rejects.toMatchObject({
          failure: "disconnected",
          exitCode: null,
          signalCode: null,
        });
      expect(browser.listenerCount("disconnected")).toBe(0);
    },
  );

  it("reports bounded timeout diagnostics", async () => {
    await expect(
      waitForBrowserDevtoolsPort({
        child: new ChildProcess(),
        executable: process.execPath,
        activePortPath: join(await temporaryRoot(), "DevToolsActivePort"),
        stderr: () => "",
        timeoutMs: 20,
        pollIntervalMs: 5,
      }),
    ).rejects.toMatchObject({
      _tag: "BrowserStartupError",
      failure: "timeout",
      exitCode: null,
      signalCode: null,
      startupTimeoutMs: 20,
      message: expect.stringMatching(/timeoutMs=20.*stderr=<empty>$/u),
    });
  });

  it("names the owner's deadline when a caller omits one", async ({
    processes,
  }) => {
    const root = await temporaryRoot();
    const child = processes.spawn(process.execPath, ["-e", "process.exit(3)"]);

    const failure = await waitForBrowserDevtoolsPort({
      child,
      executable: process.execPath,
      activePortPath: join(root, "DevToolsActivePort"),
      stderr: () => "owner default fixture",
      pollIntervalMs: 5,
    }).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(BrowserStartupError);
    expect(failure).toMatchObject({
      failure: "exited",
      exitCode: 3,
      startupTimeoutMs: BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS,
    });
    expect(String(failure)).toContain(
      `timeoutMs=${String(BROWSER_DEVTOOLS_STARTUP_TIMEOUT_MS)}`,
    );
  });

  it.each(["valid", "failed"] as const)(
    "keeps a terminal startup outcome observed during a %s port read",
    async (read) => {
      const root = await temporaryRoot();
      const portPath = join(root, "DevToolsActivePort");
      await writeFile(portPath, "43117\n/devtools/browser/fixture");
      const spawnError = new Error("fixture launch failed");
      for (const failure of ["exited", "spawn-error"] as const) {
        const child = new ChildProcess();
        const pending = waitForBrowserDevtoolsPort({
          child,
          executable: process.execPath,
          activePortPath: read === "valid" ? portPath : root,
          stderr: () => "fixture startup diagnostic",
        });
        if (failure === "spawn-error") child.emit("error", spawnError);
        Object.defineProperty(child, "exitCode", { value: 3 });
        child.emit("exit", 3, null);
        await expect(pending, failure).rejects.toMatchObject({
          _tag: "BrowserStartupError",
          failure,
          exitCode: failure === "exited" ? 3 : null,
          stderr: "fixture startup diagnostic",
          ...(failure === "spawn-error" ? { cause: spawnError } : {}),
        });
      }
    },
  );
});

const temporaryRoot = async (): Promise<string> => {
  return createTestTempDirectory("rea-browser-startup-");
};
