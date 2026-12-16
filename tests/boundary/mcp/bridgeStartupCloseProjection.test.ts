import { spawn, type ChildProcess } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { finishAnalysisCommand } from "../../../src/cli/finishAnalysisCommand.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { ok } from "../../../src/domain/result.js";
import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import type { GhidraLauncher } from "../../../src/ghidra/GhidraLauncher.js";
import { GhidraProvider } from "../../../src/ghidra/GhidraProvider.js";
import type { GhidraProviderClientFactory } from "../../../src/ghidra/GhidraProviderClient.js";
import { SUPPORTED_GHIDRA_VERSION } from "../../../src/ghidra/GhidraReleasePolicy.js";
import {
  projectSessionError,
  type GhidraProjection,
} from "../../../src/ghidra/GhidraSessionErrorProjection.js";
import type { GhidraTransportKind } from "../../../src/ghidra/GhidraTransport.js";
import type {
  BridgeLaunch,
  BridgeLauncher,
  BridgeSession,
} from "../../../src/hopper/BridgeLauncher.js";
import { resolveHopperAnalysisProfile } from "../../../src/hopper/HopperAnalysisProfile.js";
import { HopperClient } from "../../../src/hopper/HopperClient.js";
import { hopperCapabilities } from "../../../src/hopper/HopperProviderCapabilities.js";
import { HOPPER_PROVIDER_IDENTITY } from "../../../src/hopper/HopperProviderMetadata.js";
import { silentLogger } from "../../../src/logger.js";
import type {
  AnalysisClient,
  AnalysisProviderCandidate,
} from "../../../src/ports/AnalysisProvider.js";
import { ArtifactResourceScope } from "../../../src/resources/index.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { minimalElfImage } from "../../fixtures/nativeHeaders.js";
import { stopProviderProcessFixture } from "../../fixtures/providerProcess.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { waitForExit as waitForChildExit } from "../../support/process/processFixture.js";
import { GhidraFixtureLauncher } from "../providers/ghidra/ghidraClient.fixture.js";
import { ghidraInstallationHost } from "./ghidraMcpHarness.js";

const GHIDRA_INSTALL = `/opt/ghidra_${SUPPORTED_GHIDRA_VERSION}_PUBLIC`;
const HOST_TRANSPORT: GhidraTransportKind =
  process.platform === "win32" ? "authenticated-loopback-tcp" : "unix-socket";

const createMinimalElfTarget = (): Promise<string> =>
  createTestTempFile("rea-bridge-projection-", "target.elf", minimalElfImage());

class ProjectionHopperLauncher implements BridgeLauncher {
  readonly sessions: BridgeSession[] = [];
  readonly processes: ChildProcess[] = [];
  allowCleanup = false;
  beforeLaunch?: () => Promise<void>;
  beforeCleanup?: () => Promise<void>;

  constructor() {
    onTestFinished(async () => {
      for (const child of this.processes)
        await stopProviderProcessFixture(child);
      for (const session of this.sessions)
        await rm(session.directory, { recursive: true, force: true });
    });
  }

  async launch(session: BridgeSession) {
    this.sessions.push(session);
    if (this.beforeLaunch !== undefined) await this.beforeLaunch();
    const preparedImagePath = join(session.directory, "image.macho");
    await writeFile(preparedImagePath, "owned prepared backing image");
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => undefined, 1000)"],
      { stdio: "ignore" },
    );
    this.processes.push(child);
    const launch: BridgeLaunch = {
      process: child,
      ownsProcessLifetime: true,
      providerLifetime: "launcher-process",
      shutdownMode: "process-cleanup",
      preparedImagePath,
      cleanup: async () => {
        if (this.beforeCleanup !== undefined) await this.beforeCleanup();
        if (!this.allowCleanup)
          return {
            cleaned: false,
            reason: "fixture hopper cleanup denied",
          };
        await stopProviderProcessFixture(child);
        return { cleaned: true, signaled: true };
      },
    };
    return ok(launch);
  }
}

const createGhidraSessionHarness = async (options: {
  readonly launcher: GhidraLauncher;
  readonly startupTimeoutMs?: number;
  readonly onClientCreated?: (client: GhidraClient) => void;
}) => {
  const factory: GhidraProviderClientFactory = (clientOptions) => {
    const client = new GhidraClient({
      ...clientOptions,
      launcher: options.launcher,
      transport: HOST_TRANSPORT,
      platform: process.platform,
      ...(options.startupTimeoutMs === undefined
        ? {}
        : { startupTimeoutMs: options.startupTimeoutMs }),
    });
    options.onClientCreated?.(client);
    return client;
  };
  const config = parseConfig({
    GHIDRA_INSTALL_DIR: GHIDRA_INSTALL,
    ...(options.startupTimeoutMs === undefined
      ? {}
      : {
          REA_GHIDRA_STARTUP_TIMEOUT_MS: String(
            Math.max(1_000, options.startupTimeoutMs),
          ),
        }),
  });
  if (!config.ok) throw config.error;
  const provider = new GhidraProvider(
    config.value,
    silentLogger,
    {},
    ghidraInstallationHost(),
    factory,
  );
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const harness = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "ghidra-projection-baseline", version: "1.0.0" },
    serverOptions: { logger: silentLogger },
  });
  onTestFinished(async () => {
    await harness.close();
  });
  const targetPath = await createMinimalElfTarget();
  const opened = await harness.client.callTool({
    name: "open_binary",
    arguments: { path: targetPath },
  });
  expect(opened.isError).not.toBe(true);
  return {
    session,
    mcp: harness.client,
    projection: {
      limits: config.value,
      programName: undefined,
      source: "fresh-import",
    } satisfies GhidraProjection,
  };
};

const executeForCli = async (
  session: ReturnType<typeof composeBinarySession>,
  signal?: AbortSignal,
) => {
  const result = await session.execute(
    "list_strings",
    {},
    signal === undefined ? undefined : { signal },
  );
  return result.ok ? ok({ ok: true }) : result;
};

const createHopperSessionHarness = async (client: HopperClient) => {
  const fallbackScope = new ArtifactResourceScope();
  onTestFinished(async () => {
    await fallbackScope.close();
  });
  const provider: AnalysisProviderCandidate = {
    identity: () => HOPPER_PROVIDER_IDENTITY,
    capabilities: () => hopperCapabilities(),
    inspectAvailability: () => ({
      status: "available",
      code: null,
      reason: null,
      diagnostics: {},
    }),
    inspectTargetSupport: () => ({
      status: "supported",
      code: null,
      reason: null,
      diagnostics: {},
    }),
    resolveAnalysisProfile: (target, options) =>
      resolveHopperAnalysisProfile(target, {
        launcherPath: process.execPath,
        loaderArgsOverride: [],
        provider: HOPPER_PROVIDER_IDENTITY,
        resourceScope: options?.resourceScope ?? fallbackScope.forCloseOwners(),
      }),
    createClient: (): AnalysisClient => ({
      execute: async (operation, _parameters, options) => {
        const started = await client.start(options?.signal);
        if (!started.ok) return started;
        throw new Error(
          `Expected Hopper startup to fail for projection scenario ${operation}`,
        );
      },
      operationHealthSnapshot: () => client.operationHealth(),
      close: () => client.close(),
    }),
  };
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const harness = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "hopper-projection-baseline", version: "1.0.0" },
    serverOptions: { logger: silentLogger },
  });
  onTestFinished(async () => {
    await harness.close();
  });
  const opened = await harness.client.callTool({
    name: "open_binary",
    arguments: { path: process.execPath, provider_id: "hopper" },
  });
  expect(opened.isError).not.toBe(true);
  return { session, mcp: harness.client };
};

describe("CLI and MCP structured failure projections for bridge startup/close", () => {
  it("projects Ghidra failed close and start-waiting-on-failed-close distinctly through CLI and MCP", async () => {
    const fixture = new GhidraFixtureLauncher();
    const closeGate = phaseGate();
    let allowCleanup = false;
    let firstCleanup = true;
    let rawClient: GhidraClient | undefined;
    const launcher: GhidraLauncher = {
      async launch(session) {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        return ok({
          ...launched.value,
          cleanup: async () => {
            if (firstCleanup) {
              firstCleanup = false;
              await closeGate.hold();
            }
            if (!allowCleanup)
              return {
                cleaned: false as const,
                reason: "fixture ghidra cleanup denied",
              };
            const child = launched.value.process;
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await waitForChildExit(child, 5_000);
            return { cleaned: true as const, signaled: true };
          },
        });
      },
    };
    const { session, mcp, projection } = await createGhidraSessionHarness({
      launcher,
      onClientCreated: (created) => {
        rawClient = created;
      },
    });
    onTestFinished(async () => {
      allowCleanup = true;
      closeGate.release();
      await rawClient?.close();
    });

    const warm = await mcp.callTool({ name: "list_strings", arguments: {} });
    expect(warm.isError).not.toBe(true);
    if (rawClient === undefined) throw new Error("Expected GhidraClient");

    // Hold a failing close in flight while a concurrent start() waits on it.
    const closing = rawClient.close();
    await closeGate.reached(closing, "Ghidra failing close");
    const waitingStart = rawClient.start();
    closeGate.release();
    const [closedRaw, waitedRaw] = await Promise.all([closing, waitingStart]);
    expect(closedRaw.ok).toBe(false);
    expect(waitedRaw.ok).toBe(false);
    if (closedRaw.ok || waitedRaw.ok)
      throw new Error("Expected failed close and blocked start");

    // 1. start() waiting on an in-flight failed close returns a new
    // "Ghidra cleanup remains incomplete" session error (primary_error + cleanup_error).
    expect(waitedRaw.error).toMatchObject({
      kind: "process",
      message: "Ghidra cleanup remains incomplete",
      cleanupFailure: { cleanupIncomplete: true },
    });
    const projectedWaited = projectSessionError(
      "list_strings",
      waitedRaw.error,
      projection,
    );
    for (const lifetime of ["invocation", "continuing"] as const) {
      expect(
        analysisErrorProjectionSchema.parse(
          projectAnalysisError(projectedWaited, lifetime),
        ),
      ).toMatchObject({
        code: "cleanup_incomplete",
        category: "execution_failure",
        retryable: false,
        retry_class: "never",
        details: {
          provider_id: "ghidra",
          operation: "list_strings",
          cleanup: "incomplete",
          execution_failure: "execution_failure",
          diagnostics: {
            primary_error: {
              code: "execution_failure",
              category: "execution_failure",
            },
            cleanup_error: {
              code: "cleanup_incomplete",
              category: "execution_failure",
            },
          },
        },
      });
    }

    // 2. After a failed close settles while resources remain owned, a later
    // start() hits #hasOwnedResources() ("Ghidra client is already started").
    const mcpAfterFailedClose = await mcp.callTool({
      name: "list_strings",
      arguments: {},
    });
    expect(mcpAfterFailedClose.isError).toBe(true);
    expect(parseMcpToolError(mcpAfterFailedClose).error).toMatchObject({
      code: "execution_failure",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      details: {
        provider_id: "ghidra",
        operation: "list_strings",
        diagnostics: {
          failure_kind: "protocol",
          failure_message: "Ghidra client is already started",
        },
      },
    });

    const cliStartResult = await finishAnalysisCommand(
      () => executeForCli(session),
      { close: async () => undefined },
      "ghidra",
      "list_strings",
      new AbortController().signal,
    );
    expect(cliStartResult.ok).toBe(false);
    if (!cliStartResult.ok) {
      expect(
        analysisErrorProjectionSchema.parse(cliStartResult.error),
      ).toMatchObject({
        code: "execution_failure",
        category: "execution_failure",
        retryable: false,
        retry_class: "never",
        details: {
          provider_id: "ghidra",
          operation: "list_strings",
          diagnostics: {
            failure_kind: "protocol",
            failure_message: "Ghidra client is already started",
          },
        },
      });
    }

    // 3. Public MCP and CLI projections for failed close_binary, then retry.
    const mcpClose = await mcp.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(mcpClose.isError).toBe(true);
    expect(parseMcpToolError(mcpClose).error).toMatchObject({
      code: "cleanup_incomplete",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      recovery: {
        kind: "retry_cleanup",
        operation: "close_binary",
      },
      details: {
        provider_id: "ghidra",
        cleanup: "incomplete",
        execution_failure: "execution_failure",
      },
    });
    expect(
      analysisErrorProjectionSchema.parse(
        projectAnalysisError(closedRaw.error, "invocation"),
      ),
    ).toMatchObject({
      code: "cleanup_incomplete",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      details: {
        provider_id: "ghidra",
        operation: "close_binary",
        cleanup: "incomplete",
        execution_failure: "execution_failure",
      },
    });

    allowCleanup = true;
    const retriedClose = await mcp.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(retriedClose.isError).not.toBe(true);
  });

  it("projects Ghidra startup timeout (and memoized repeat) and cancelled startup cleanly through CLI and MCP", async () => {
    const fixture = new GhidraFixtureLauncher("silent");
    let rawClient: GhidraClient | undefined;
    const { session, mcp } = await createGhidraSessionHarness({
      launcher: fixture,
      startupTimeoutMs: 250,
      onClientCreated: (created) => {
        rawClient = created;
      },
    });

    const mcpFirst = await mcp.callTool({
      name: "list_strings",
      arguments: {},
    });
    expect(mcpFirst.isError).toBe(true);
    const firstProjection = parseMcpToolError(mcpFirst).error;
    expect(firstProjection).toMatchObject({
      code: "provider_timeout",
      category: "timeout",
      retryable: true,
      retry_class: "same_call",
      recovery: {
        kind: "inspect_timeout_state",
        operation: "list_strings",
      },
      details: {
        operation: "list_strings",
        limit: {
          setting: "ghidra.startup_timeout_ms",
          applies_at: "next_startup",
        },
        diagnostics: {
          failure_kind: "timeout",
          failure_message: "Ghidra startup deadline elapsed",
        },
      },
    });
    expect(fixture.processes).toHaveLength(1);

    const mcpSecond = await mcp.callTool({
      name: "list_strings",
      arguments: {},
    });
    expect(mcpSecond.isError).toBe(true);
    expect(parseMcpToolError(mcpSecond).error).toEqual(firstProjection);
    expect(fixture.processes).toHaveLength(1);

    const cliRepeat = await finishAnalysisCommand(
      () => executeForCli(session),
      { close: async () => undefined },
      "ghidra",
      "list_strings",
      new AbortController().signal,
    );
    expect(cliRepeat.ok).toBe(false);
    if (!cliRepeat.ok) {
      expect(
        analysisErrorProjectionSchema.parse(cliRepeat.error),
      ).toMatchObject({
        code: "provider_timeout",
        category: "timeout",
        retryable: true,
        retry_class: "same_call",
        recovery: {
          kind: "inspect_timeout_state",
          operation: "list_strings",
        },
        details: {
          operation: "list_strings",
          limit: {
            setting: "ghidra.startup_timeout_ms",
            applies_at: "next_invocation",
            environment: "REA_GHIDRA_STARTUP_TIMEOUT_MS",
          },
          diagnostics: {
            failure_kind: "timeout",
            failure_message: "Ghidra startup deadline elapsed",
          },
        },
      });
    }

    const abortController = new AbortController();
    abortController.abort("caller cancelled ghidra startup");
    const cliCancelled = await finishAnalysisCommand(
      () => executeForCli(session, abortController.signal),
      { close: async () => undefined },
      "ghidra",
      "list_strings",
      abortController.signal,
    );
    expect(cliCancelled.ok).toBe(false);
    if (!cliCancelled.ok) {
      expect(
        analysisErrorProjectionSchema.parse(cliCancelled.error),
      ).toMatchObject({
        code: "cancelled",
        category: "cancelled",
        retryable: true,
        retry_class: "same_call",
        details: {
          operation: "list_strings",
          cleanup: "complete",
        },
      });
    }
    await rawClient?.close();
  });

  it("projects Hopper failed close, start-waiting-on-failed-close, timeout cleanup, cancel, and owner close through CLI and MCP", async () => {
    const closeGate = phaseGate();
    const launcher = new ProjectionHopperLauncher();
    const client = new HopperClient({
      launcher,
      startupTimeoutMs: 100,
    });
    onTestFinished(async () => {
      launcher.allowCleanup = true;
      closeGate.release();
      await client.close();
    });
    const { session, mcp } = await createHopperSessionHarness(client);

    // 1. Startup timeout with incomplete cleanup through real MCP and CLI.
    const mcpTimeout = await mcp.callTool({
      name: "list_strings",
      arguments: {},
    });
    expect(mcpTimeout.isError).toBe(true);
    const mcpTimeoutProjection = parseMcpToolError(mcpTimeout).error;
    expect(mcpTimeoutProjection).toMatchObject({
      code: "cleanup_incomplete",
      category: "timeout",
      retryable: false,
      retry_class: "change_first",
      details: {
        stage: "startup",
        cleanup: "incomplete",
        execution_failure: "provider_timeout",
        limit: {
          setting: "hopper.startup_timeout_ms",
          applies_at: "next_startup",
        },
        diagnostics: {
          primary_error: {
            code: "provider_timeout",
            category: "timeout",
          },
          cleanup_error: {
            code: "cleanup_incomplete",
            category: "execution_failure",
            details: {
              provider_id: "hopper",
              operation: "close_binary",
            },
          },
        },
      },
    });
    expect(mcpTimeoutProjection.remediation.action).toContain(
      "retry close_binary",
    );

    const cliTimeout = await finishAnalysisCommand(
      () => executeForCli(session),
      { close: async () => undefined },
      "hopper",
      "list_strings",
      new AbortController().signal,
    );
    expect(cliTimeout.ok).toBe(false);
    if (!cliTimeout.ok) {
      const cliTimeoutProjection = analysisErrorProjectionSchema.parse(
        cliTimeout.error,
      );
      expect(cliTimeoutProjection).toMatchObject({
        code: "cleanup_incomplete",
        category: "timeout",
        retryable: false,
        retry_class: "change_first",
        details: {
          stage: "startup",
          cleanup: "incomplete",
          execution_failure: "provider_timeout",
          limit: {
            setting: "hopper.startup_timeout_ms",
            applies_at: "next_invocation",
            environment: "REA_HOPPER_STARTUP_TIMEOUT_MS",
          },
        },
      });
      expect(cliTimeoutProjection.remediation.action).toContain(
        "This command has ended",
      );
    }

    // 2. start() waiting on an in-flight failed close returns the exact failed
    // close Result (preserving Hopper's direct ProviderCleanupError and recovery).
    let gateOnce = true;
    launcher.beforeCleanup = async () => {
      if (!gateOnce) return;
      gateOnce = false;
      await closeGate.hold();
    };
    const closing = client.close();
    await closeGate.reached(closing, "Hopper failing close");
    const waitingStart = client.start();
    closeGate.release();
    const [closedRaw, waitedRaw] = await Promise.all([closing, waitingStart]);
    expect(closedRaw.ok).toBe(false);
    expect(waitedRaw.ok).toBe(false);
    if (closedRaw.ok || waitedRaw.ok)
      throw new Error("Expected failed Hopper close");
    expect(waitedRaw).toBe(closedRaw);

    const cliFailedClose = analysisErrorProjectionSchema.parse(
      projectAnalysisError(closedRaw.error, "invocation"),
    );
    const cliStartOnFailedClose = analysisErrorProjectionSchema.parse(
      projectAnalysisError(waitedRaw.error, "invocation"),
    );
    const mcpStartOnFailedClose = analysisErrorProjectionSchema.parse(
      projectAnalysisError(waitedRaw.error, "continuing"),
    );
    expect(cliStartOnFailedClose).toEqual(cliFailedClose);
    expect(cliFailedClose).toMatchObject({
      code: "cleanup_incomplete",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      details: {
        provider_id: "hopper",
        operation: "close_binary",
        cleanup: "incomplete",
        execution_failure: "execution_failure",
      },
    });
    expect(mcpStartOnFailedClose).toMatchObject({
      code: "cleanup_incomplete",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      details: {
        provider_id: "hopper",
        operation: "close_binary",
        cleanup: "incomplete",
        execution_failure: "execution_failure",
      },
    });
    expect(mcpStartOnFailedClose.remediation.action).toContain(
      "retry close_binary",
    );

    // 3. Real MCP close_binary failure projection (includes retry_cleanup recovery).
    const mcpClose = await mcp.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(mcpClose.isError).toBe(true);
    const mcpCloseProjection = parseMcpToolError(mcpClose).error;
    expect(mcpCloseProjection).toMatchObject({
      code: "cleanup_incomplete",
      category: "execution_failure",
      retryable: false,
      retry_class: "never",
      recovery: {
        kind: "retry_cleanup",
        operation: "close_binary",
      },
      details: {
        provider_id: "hopper",
        operation: "close_binary",
        cleanup: "incomplete",
        execution_failure: "execution_failure",
      },
    });

    // 4. Pre-aborted startup wait projection through CLI and MCP.
    const abortController = new AbortController();
    abortController.abort("caller cancelled hopper startup");
    const abortedStart = await client.start(abortController.signal);
    expect(abortedStart.ok).toBe(false);
    if (!abortedStart.ok) {
      const cliCancelled = analysisErrorProjectionSchema.parse(
        projectAnalysisError(abortedStart.error, "invocation"),
      );
      const mcpCancelled = analysisErrorProjectionSchema.parse(
        projectAnalysisError(abortedStart.error, "continuing"),
      );
      for (const projection of [cliCancelled, mcpCancelled]) {
        expect(projection).toMatchObject({
          code: "cancelled",
          category: "cancelled",
          retryable: true,
          retry_class: "same_call",
          details: {
            operation: "hopper",
            cleanup: "complete",
          },
        });
      }
    }

    // 5. Cleanup retry succeeds through real MCP close_binary.
    launcher.allowCleanup = true;
    const mcpRetriedClose = await mcp.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(mcpRetriedClose.isError).not.toBe(true);

    // 6. Owner close during startup projects HopperBridgeProtocolError distinctly.
    const launchGate = phaseGate();
    launcher.beforeLaunch = async () => {
      await launchGate.hold();
    };
    const starting = client.start();
    await launchGate.reached(starting, "Hopper owner close during startup");
    const closingDuringStartup = client.close();
    launchGate.release();
    const [closedStart, closeResult] = await Promise.all([
      starting,
      closingDuringStartup,
    ]);
    expect(closeResult).toEqual(ok(null));
    expect(closedStart.ok).toBe(false);
    if (!closedStart.ok) {
      for (const lifetime of ["invocation", "continuing"] as const) {
        expect(
          analysisErrorProjectionSchema.parse(
            projectAnalysisError(closedStart.error, lifetime),
          ),
        ).toMatchObject({
          code: "unreadable_output",
          category: "execution_failure",
          retryable: false,
          retry_class: "never",
        });
      }
    }
  });
});
