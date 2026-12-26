import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { expect, it as test, vi } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { analysisErrorRemediationAction } from "../../../src/domain/analysisErrorPresentation.js";
import { cleanupRetryRemediation } from "../../../src/domain/analysisErrorRecovery.js";
import { elfNoteFixture } from "../../../src/native/elf/ElfNotes.fixture.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  exportsOf,
  session as kunaSession,
  unprovenCleanupLauncher,
} from "../providers/kuna/kunaSessionFixture.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { fakeKunaCalls } from "../providers/kuna/fakeKuna.js";

const it = test.skipIf(process.platform === "win32");

const retainedCommand = async (
  command: "decompile-graph" | "decompile-project" | "--version",
  profile: "compact" | "off" = "off",
  project: "hang" | "exit-failure" = "hang",
) => {
  let holdVersionStop = false;
  const unproven = unprovenCleanupLauncher(command);
  const fixture = await kunaSession(
    "rea-kuna-close-retry-mcp-",
    command === "decompile-graph" ? { graph: "hang" } : { project },
    command === "decompile-graph" ? { REA_KUNA_PROJECT_TIMEOUT_MS: "500" } : {},
    (options) =>
      command === "--version" && !holdVersionStop
        ? spawnOwnedProviderProcess(options)
        : unproven.launcher(options),
    undefined,
    {
      bytes: elfNoteFixture({ bits: 64, type: 2 }),
      format: "elf",
      architecture: "x86_64",
    },
  );
  const { client } = await createApplicationMcpHarness({
    session: createTestBinarySession(fixture.provider),
    serverOptions: { environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: profile } },
    schemaValidator: createMcpSchemaValidation(),
  });
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }, { timeout: 10000 });
  return {
    unproven,
    fixture,
    program: fixture.target.path,
    client,
    call,
    holdProbe: () => {
      holdVersionStop = true;
    },
  };
};

const sessionStatus = async (
  client: Client,
  detail: "summary" | "complete" = "summary",
) =>
  toolContract("binary_session").outputSchema.parse(
    (await client.callTool({ name: "binary_session", arguments: { detail } }))
      .structuredContent,
  ).result;

it.each([
  ["procedure_callees", { procedure: "main" }, "compact"],
  ["get_call_graph", { address: "0x1000", direction: "forward" }, "off"],
  [
    "trace_call_path",
    { start: "main", goal: "parse", direction: "forward" },
    "compact",
  ],
] as const)(
  "reports the active command owner after %s cannot confirm a stop",
  async (name, args, profile) => {
    const { unproven, fixture, program, client, call } = await retainedCommand(
      "decompile-graph",
      profile,
    );
    try {
      expect((await call("open_binary", { path: program })).isError).not.toBe(
        true,
      );
      const initial = await sessionStatus(client);
      expect(initial).toMatchObject({ open: true, cleanup_pending: false });
      expect(initial).not.toHaveProperty("active_command_cleanup");
      expect(parseMcpToolError(await call(name, args)).error.code).toBe(
        "cleanup_incomplete",
      );
      const calls = await fakeKunaCalls(fixture.kuna);
      expect(
        calls.filter(({ argv }) => argv[0] === "decompile-graph"),
      ).toHaveLength(1);
      for (const detail of ["summary", "complete"] as const) {
        const active = await sessionStatus(client, detail);
        expect(active).toMatchObject({
          open: true,
          cleanup_pending: true,
          active_command_cleanup: {
            providers: [{ provider_id: "kuna", unconfirmed_stops: 1 }],
            close_operation: "close_binary",
          },
        });
        expect(active).not.toHaveProperty("cleanup_retry");
      }
      expect(await fakeKunaCalls(fixture.kuna)).toEqual(calls);
      expect(parseMcpToolError(await call("close_binary")).error.code).toBe(
        "cleanup_incomplete",
      );
      const retired = await sessionStatus(client);
      expect(retired).toMatchObject({
        open: false,
        cleanup_pending: true,
        cleanup_retry: { operation: "close_binary" },
      });
      expect(retired).not.toHaveProperty("active_command_cleanup");
      unproven.release();
      expect((await call("close_binary")).isError).not.toBe(true);
      const done = await sessionStatus(client);
      expect(done).toMatchObject({ open: false, cleanup_pending: false });
      expect(done).not.toHaveProperty("active_command_cleanup");
      expect(done).not.toHaveProperty("cleanup_retry");
    } finally {
      unproven.release();
    }
  },
);

it("observes the retained lazy version probe without issuing another probe", async () => {
  const { unproven, fixture, program, client, call, holdProbe } =
    await retainedCommand("--version", "compact");
  try {
    expect((await call("open_binary", { path: program })).isError).not.toBe(
      true,
    );
    holdProbe();
    const before = await fakeKunaCalls(fixture.kuna);
    const result = await call("list_strings");
    expect(result.isError).toBe(true);
    const calls = await fakeKunaCalls(fixture.kuna);
    expect(calls.slice(before.length).map(({ argv }) => argv[0])).toEqual([
      "--version",
    ]);
    expect(await sessionStatus(client)).toMatchObject({
      open: true,
      cleanup_pending: true,
      active_command_cleanup: {
        providers: [{ provider_id: "kuna", unconfirmed_stops: 1 }],
        close_operation: "close_binary",
      },
    });
    expect(await fakeKunaCalls(fixture.kuna)).toEqual(calls);
    expect((await call("close_binary")).isError).toBe(true);
    unproven.release();
    expect((await call("close_binary")).isError).not.toBe(true);
    expect(await sessionStatus(client)).toMatchObject({
      open: false,
      cleanup_pending: false,
    });
  } finally {
    unproven.release();
  }
});

it("reports a retained background export for the active project before close", async () => {
  const { unproven, fixture, program, client, call } = await retainedCommand(
    "decompile-project",
    "off",
    "exit-failure",
  );
  try {
    expect((await call("open_binary", { path: program })).isError).not.toBe(
      true,
    );
    await call("procedure_pseudo_code", { procedure: "main" });
    await expect
      .poll(() => fixture.provider.hasPendingOwnedResources())
      .toBe(true);
    expect(await sessionStatus(client)).toMatchObject({
      open: true,
      cleanup_pending: true,
      active_command_cleanup: {
        providers: [{ provider_id: "kuna", unconfirmed_stops: 1 }],
        close_operation: "close_binary",
      },
    });
    expect(await exportsOf(fixture.kuna)).toHaveLength(1);
    unproven.release();
    expect((await call("close_binary")).isError).not.toBe(true);
    expect(await sessionStatus(client)).toMatchObject({
      open: false,
      cleanup_pending: false,
    });
  } finally {
    unproven.release();
  }
});

it("names the same-connection close_binary retry for an unproven Kuna export stop", async () => {
  const { unproven, fixture, program, client, call } =
    await retainedCommand("decompile-project");
  const targetBytes = await readFile(program);
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  try {
    const opened = await call("open_binary", { path: program });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const text = await call("procedure_pseudo_code", { procedure: "main" });
    expect(text.isError, JSON.stringify(text.content)).not.toBe(true);
    await expect.poll(() => exportsOf(fixture.kuna)).toHaveLength(1);

    const failed = parseMcpToolError(await call("close_binary"));
    const delivered = delivery.mock.calls.at(-1)?.[0];
    if (delivered === undefined)
      throw new Error("Expected the typed close failure at delivery");
    expect(delivered.cleanupIncomplete).toBe(true);
    expect(failed.error).toMatchObject({
      code: "cleanup_incomplete",
      retryable: false,
      recovery: { kind: "retry_cleanup", operation: "close_binary" },
      details: {
        provider_id: "kuna",
        operation: "close_binary",
        cleanup: "incomplete",
        diagnostics: { reason: "decompile-project stop unproven" },
      },
    });
    expect(failed.error.remediation.action).toBe(
      `${analysisErrorRemediationAction(delivered)} ${cleanupRetryRemediation({ operation: "close_binary" })}`,
    );
    const pendingStatus = await sessionStatus(client);
    expect(pendingStatus).toMatchObject({
      open: false,
      cleanup_pending: true,
      cleanup_retry: { operation: "close_binary" },
    });
    const unavailable = pendingStatus.tool_availability.groups.find(
      ({ names }) => names.includes("procedure_assembly"),
    );
    expect(unavailable).toMatchObject({
      available: false,
      reason: "target_required",
      remediation: expect.stringContaining(
        cleanupRetryRemediation({ operation: "close_binary" }),
      ),
    });
    const blocked = parseMcpToolError(
      await call("open_binary", { path: program }),
    );
    expect(blocked.error.code).toBe("cleanup_incomplete");
    expect(blocked.error).not.toHaveProperty("recovery");

    const repeated = parseMcpToolError(await call("close_binary"));
    expect(repeated.error).toMatchObject({
      code: "cleanup_incomplete",
      recovery: { kind: "retry_cleanup", operation: "close_binary" },
    });

    unproven.release();
    const recovered = await call("close_binary");
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    const settledStatus = await sessionStatus(client);
    expect(settledStatus).toMatchObject({
      open: false,
      cleanup_pending: false,
    });
    expect(settledStatus).not.toHaveProperty("cleanup_retry");
    expect(await readdir(join(fixture.cacheRoot, "staging"))).toEqual([]);
    expect(Buffer.compare(await readFile(program), targetBytes)).toBe(0);
  } finally {
    delivery.mockRestore();
    unproven.release();
  }
});
