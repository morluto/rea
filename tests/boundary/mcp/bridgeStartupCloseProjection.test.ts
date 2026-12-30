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
import {
  createApplicationMcpHarness,
  type ApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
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

const project = (error: Parameters<typeof projectAnalysisError>[0]) =>
  (["invocation", "continuing"] as const).map((lifetime) =>
    analysisErrorProjectionSchema.parse(projectAnalysisError(error, lifetime)),
  );

const failure = <Failed>(
  result:
    | { readonly ok: true }
    | { readonly ok: false; readonly error: Failed },
): Failed => {
  if (result.ok) throw new Error("Expected the bridge operation to fail");
  return result.error;
};

const cliFailure = async (
  session: Parameters<typeof executeForCli>[0],
  provider: "ghidra" | "hopper",
  signal = new AbortController().signal,
) =>
  analysisErrorProjectionSchema.parse(
    failure(
      await finishAnalysisCommand(
        () => executeForCli(session, signal),
        { close: async () => undefined },
        provider,
        "list_strings",
        signal,
      ),
    ),
  );

const mcpFailure = async (
  mcp: ApplicationMcpHarness["client"],
  name: "list_strings" | "close_binary",
) => {
  const reply = await mcp.callTool({ name, arguments: {} });
  expect(reply.isError).toBe(true);
  return parseMcpToolError(reply).error;
};

const expectMcpSuccess = async (
  mcp: ApplicationMcpHarness["client"],
  name: "list_strings" | "close_binary",
) =>
  expect((await mcp.callTool({ name, arguments: {} })).isError).not.toBe(true);

const executionFailure = {
  code: "execution_failure",
  category: "execution_failure",
  retryable: false,
  retry_class: "never",
};
const incompleteCleanup = (
  provider_id: "ghidra" | "hopper",
  operation = "close_binary",
) => ({
  ...executionFailure,
  code: "cleanup_incomplete",
  details: {
    provider_id,
    operation,
    cleanup: "incomplete",
    execution_failure: "execution_failure",
  },
});
const retryCleanup = {
  recovery: { kind: "retry_cleanup", operation: "close_binary" },
};
const cancelledStartup = (operation: string) => ({
  code: "cancelled",
  category: "cancelled",
  retryable: true,
  retry_class: "same_call",
  details: { operation, cleanup: "complete" },
});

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

    await expectMcpSuccess(mcp, "list_strings");
    if (rawClient === undefined) throw new Error("Expected GhidraClient");

    const closing = rawClient.close();
    await closeGate.reached(closing, "Ghidra failing close");
    const waitingStart = rawClient.start();
    closeGate.release();
    const closeError = failure(await closing);
    const startError = failure(await waitingStart);

    expect(startError).toMatchObject({
      kind: "process",
      message: "Ghidra cleanup remains incomplete",
      cleanupFailure: { cleanupIncomplete: true },
    });
    for (const projected of project(
      projectSessionError("list_strings", startError, projection),
    )) {
      expect(projected).toMatchObject(
        incompleteCleanup("ghidra", "list_strings"),
      );
      expect(projected.details?.diagnostics).toMatchObject({
        primary_error: {
          code: "execution_failure",
          category: "execution_failure",
        },
        cleanup_error: {
          code: "cleanup_incomplete",
          category: "execution_failure",
        },
      });
    }

    for (const projected of [
      await mcpFailure(mcp, "list_strings"),
      await cliFailure(session, "ghidra"),
    ])
      expect(projected).toMatchObject({
        ...executionFailure,
        details: {
          provider_id: "ghidra",
          operation: "list_strings",
          diagnostics: {
            failure_kind: "protocol",
            failure_message: "Ghidra client is already started",
          },
        },
      });

    expect(await mcpFailure(mcp, "close_binary")).toMatchObject({
      ...incompleteCleanup("ghidra"),
      ...retryCleanup,
    });
    expect(project(closeError)[0]).toMatchObject(incompleteCleanup("ghidra"));

    allowCleanup = true;
    await expectMcpSuccess(mcp, "close_binary");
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
    const timeout = (limit: Readonly<Record<string, string>>) => ({
      code: "provider_timeout",
      category: "timeout",
      retryable: true,
      retry_class: "same_call",
      recovery: { kind: "inspect_timeout_state", operation: "list_strings" },
      details: {
        operation: "list_strings",
        limit: { setting: "ghidra.startup_timeout_ms", ...limit },
        diagnostics: {
          failure_kind: "timeout",
          failure_message: "Ghidra startup deadline elapsed",
        },
      },
    });

    const first = await mcpFailure(mcp, "list_strings");
    expect(first).toMatchObject(timeout({ applies_at: "next_startup" }));
    expect(await mcpFailure(mcp, "list_strings")).toEqual(first);
    expect(await cliFailure(session, "ghidra")).toMatchObject(
      timeout({
        applies_at: "next_invocation",
        environment: "REA_GHIDRA_STARTUP_TIMEOUT_MS",
      }),
    );
    expect(fixture.processes).toHaveLength(1);

    expect(
      await cliFailure(
        session,
        "ghidra",
        AbortSignal.abort("caller cancelled ghidra startup"),
      ),
    ).toMatchObject(cancelledStartup("list_strings"));
    await rawClient?.close();
  });

  it("projects a Hopper startup timeout, failed close and cancelled start through CLI and MCP", async () => {
    const closeGate = phaseGate();
    const launcher = new ProjectionHopperLauncher();
    const client = new HopperClient({ launcher, startupTimeoutMs: 100 });
    onTestFinished(async () => {
      launcher.allowCleanup = true;
      closeGate.release();
      await client.close();
    });
    const { session, mcp } = await createHopperSessionHarness(client);
    const timeout = (limit: Readonly<Record<string, string>>) => ({
      code: "cleanup_incomplete",
      category: "timeout",
      retryable: false,
      retry_class: "change_first",
      details: {
        stage: "startup",
        cleanup: "incomplete",
        execution_failure: "provider_timeout",
        limit: { setting: "hopper.startup_timeout_ms", ...limit },
        diagnostics: {
          primary_error: { code: "provider_timeout", category: "timeout" },
          cleanup_error: {
            code: "cleanup_incomplete",
            category: "execution_failure",
            details: { provider_id: "hopper", operation: "close_binary" },
          },
        },
      },
    });

    const mcpTimeout = await mcpFailure(mcp, "list_strings");
    expect(mcpTimeout).toMatchObject(timeout({ applies_at: "next_startup" }));
    expect(mcpTimeout.remediation.action).toContain("retry close_binary");
    const cliTimeout = await cliFailure(session, "hopper");
    expect(cliTimeout).toMatchObject(
      timeout({
        applies_at: "next_invocation",
        environment: "REA_HOPPER_STARTUP_TIMEOUT_MS",
      }),
    );
    expect(cliTimeout.remediation.action).toContain("This command has ended");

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
    const [closed, waited] = await Promise.all([closing, waitingStart]);
    expect(waited).toBe(closed);
    const projections = project(failure(closed));
    for (const projected of projections)
      expect(projected).toMatchObject(incompleteCleanup("hopper"));
    expect(projections[1]?.remediation.action).toContain("retry close_binary");

    expect(await mcpFailure(mcp, "close_binary")).toMatchObject({
      ...incompleteCleanup("hopper"),
      ...retryCleanup,
    });

    const cancelled = await client.start(
      AbortSignal.abort("caller cancelled hopper startup"),
    );
    for (const projected of project(failure(cancelled)))
      expect(projected).toMatchObject(cancelledStartup("hopper"));

    launcher.allowCleanup = true;
    await expectMcpSuccess(mcp, "close_binary");
  });

  it("closes a Hopper bridge that is still starting", async () => {
    const launcher = new ProjectionHopperLauncher();
    launcher.allowCleanup = true;
    const launchGate = phaseGate();
    launcher.beforeLaunch = () => launchGate.hold();
    const client = new HopperClient({ launcher });
    onTestFinished(async () => {
      launchGate.release();
      await client.close();
    });
    const starting = client.start();
    await launchGate.reached(starting, "Hopper owner close during startup");
    const closing = client.close();
    launchGate.release();
    const [started, closed] = await Promise.all([starting, closing]);
    expect(closed).toEqual(ok(null));
    for (const projected of project(failure(started)))
      expect(projected).toMatchObject({
        ...executionFailure,
        code: "unreadable_output",
      });
  });
});
