import { access } from "node:fs/promises";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  observeOutcome,
  phaseArrival,
  phaseGate,
} from "../../support/lifecycleHarness.js";

import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import { ghidraInstallationHost } from "./ghidraMcpHarness.js";
import { GhidraProvider } from "../../../src/ghidra/GhidraProvider.js";
import type { GhidraProviderClientFactory } from "../../../src/ghidra/GhidraProviderClient.js";
import { defaultGhidraTransport } from "../../../src/ghidra/GhidraTransport.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";

import { launchOwnedGhidraFixture } from "../../fixtures/ghidraRuntime.js";
import { waitFor } from "../../support/testWait.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

it.each([0, 1])(
  "releases cancelled MCP startup caller %s while its peer completes and stays warm",
  async (cancelledIndex) => {
    const target = await createTestTempFile(
      "rea-shared-startup-mcp-",
      "target.exe",
      pe(0x8664),
    );
    const ghidraStartup = phaseGate();
    const admitted = [phaseArrival(), phaseArrival()];
    const roots: string[] = [];
    let startedChildren = 0;
    const startResults: (
      | Awaited<ReturnType<GhidraClient["start"]>>
      | undefined
    )[] = [];
    let producerSignal: AbortSignal | undefined;
    let startCount = 0;
    let queryCount = 0;
    const factory: GhidraProviderClientFactory = (options) => {
      const raw = new GhidraClient({
        ...options,
        platform: process.platform,
        transport: defaultGhidraTransport(process.platform),
        launcher: {
          async launch(launch, launchOptions) {
            producerSignal = launchOptions?.signal;
            await ghidraStartup.hold();
            roots.push(launch.runtimeRoot);
            const child = await launchOwnedGhidraFixture(launch);
            startedChildren += 1;
            return child;
          },
        },
      });
      return {
        start: (signal, progress) => {
          const index = startCount++;
          const pending = raw.start(signal, progress);
          admitted[index]?.arrive();
          return pending.then((result) => {
            startResults[index] = result;
            return result;
          });
        },
        close: raw.close.bind(raw),
        callTool: (operation, parameters, requestOptions) => {
          queryCount++;
          return raw.callTool(operation, parameters, requestOptions);
        },
      };
    };
    const config = parseConfig({
      GHIDRA_INSTALL_DIR:
        process.platform === "win32"
          ? "C:\\fixture\\ghidra"
          : "/fixture/ghidra",
      REA_GHIDRA_STARTUP_TIMEOUT_MS: "10000",
    });
    if (!config.ok) throw config.error;
    const provider = new GhidraProvider(
      config.value,
      silentLogger,
      {},
      ghidraInstallationHost(process.platform),
      factory,
    );
    const session = composeBinarySession(
      new AnalysisProviderRegistry([provider]),
    );
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = new Client(
      { name: "ghidra-shared-startup", version: "1.0.0" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const controllers = [new AbortController(), new AbortController()];
    const calls: Promise<
      | { ok: true; value: Awaited<ReturnType<Client["callTool"]>> }
      | { ok: false; cause: unknown }
    >[] = [];
    try {
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      const opened = await mcp.callTool({
        name: "open_binary",
        arguments: { path: target, provider_id: "ghidra" },
      });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      for (const [index, controller] of controllers.entries()) {
        const call = mcp.callTool(
          { name: "list_strings", arguments: {} },
          { signal: controller.signal },
        );
        calls.push(observeOutcome(call));
        await admitted[index]!.reached(calls[index]!, "MCP caller admission");
      }
      await ghidraStartup.reached(Promise.race(calls), "Ghidra startup");
      controllers[cancelledIndex]?.abort();
      await waitFor(() =>
        expect(startResults[cancelledIndex]).toMatchObject({
          ok: false,
          error: { kind: "cancelled" },
        }),
      );
      expect(await calls[cancelledIndex]).toMatchObject({ ok: false });
      expect(producerSignal?.aborted).toBe(false);
      expect(startedChildren).toBe(0);
      expect(queryCount).toBe(0);
      ghidraStartup.release();
      const staying = await calls[1 - cancelledIndex];
      if (staying === undefined || !staying.ok)
        throw new Error("Live MCP peer did not complete", { cause: staying });
      expect(staying.value.isError).not.toBe(true);
      expect(startResults[1 - cancelledIndex]).toMatchObject({ ok: true });
      expect(controllers[1 - cancelledIndex]?.signal.aborted).toBe(false);
      const warm = await mcp.callTool({ name: "list_strings", arguments: {} });
      expect(warm.isError).not.toBe(true);
      expect(startCount).toBe(3);
      expect(queryCount).toBe(2);
      expect(startedChildren).toBe(1);
    } finally {
      for (const controller of controllers) controller.abort();
      ghidraStartup.release();
      await Promise.allSettled(calls);
      await mcp.close();
      await server.close();
      const closed = await session.close();
      if (closed.ok) {
        for (const root of roots)
          await expect
            .soft(access(root))
            .rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const { message, diagnostics } = closed.error;
        expect
          .soft(
            closed.ok,
            JSON.stringify({
              message,
              reason: diagnostics?.reason,
              failures: diagnostics?.failures,
            }),
          )
          .toBe(true);
      }
    }
  },
);
