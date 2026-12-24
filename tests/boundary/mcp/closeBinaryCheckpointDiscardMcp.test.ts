import { dirname, join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  retainCloseOutcome,
  type CloseValue,
  type EngineCloseReport,
} from "../../../src/domain/engineCloseReport.js";
import { err, ok } from "../../../src/domain/result.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { connectGhidraMcp } from "./ghidraMcpHarness.js";
import type { AnalysisProvider } from "../../../src/ports/AnalysisProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  createBinarySessionTargets,
  createCacheProvider,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { ProcessCaptureResourceScope } from "../../../src/process/capture/ProcessCaptureLifecycle.js";

const discarded: EngineCloseReport = {
  checkpoint: {
    status: "discarded",
    reason: "superseded",
    directory: "/checkpoints/target",
  },
};

it("keeps each close fact once when the snapshot receipt repeats them", () => {
  const receipt = {
    path: "/snapshots/checkpoint.rea",
    bytes: 12,
    session_edits: { edits: ["flag"] },
  } as CloseValue;
  const failure = retainCloseOutcome(
    new ProviderCleanupError("rea", ["/runtime"], {
      reason: "cleanup denied",
    }),
    ok(receipt),
  );
  expect(failure.partialObservation).toEqual({
    saved_snapshot: { path: "/snapshots/checkpoint.rea", bytes: 12 },
    session_edits: { edits: ["flag"] },
  });
});

const discardingProvider = (
  refusal?: ProviderCleanupError,
): AnalysisProvider => {
  const provider = createCacheProvider([]);
  return {
    ...provider,
    createClient: (...args) => {
      const client = provider.createClient(...args);
      let reported = false;
      return {
        ...client,
        unsavedCloseReport: () => (reported ? null : discarded),
        close: () => {
          if (refusal !== undefined) {
            const failure = refusal;
            refusal = undefined;
            return Promise.resolve(err(failure));
          }
          const report = reported ? null : discarded;
          reported = true;
          return Promise.resolve(ok(report));
        },
      };
    },
  };
};

it("reports a close that released refused checkpoint edits, with and without a snapshot", async () => {
  const [target] = await createBinarySessionTargets();
  const session = createTestBinarySession(discardingProvider());
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "close-binary-discard", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const call = async (name: string, arguments_: Record<string, unknown>) =>
    (await callOk(client, name, arguments_)).structuredContent;
  const closeResult = (value: unknown) =>
    toolContract("close_binary").outputSchema.parse(value).result;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await call("open_binary", { path: target });
    await call("address_name", { address: "0x1000" });
    expect(closeResult(await call("close_binary", {}))).toEqual(discarded);

    await call("open_binary", { path: target });
    await call("address_name", { address: "0x1000" });
    const snapshot = join(dirname(target), "snapshot.json");
    expect(
      closeResult(await call("close_binary", { snapshot_path: snapshot })),
    ).toMatchObject({ path: snapshot, ...discarded });
  } finally {
    await Promise.allSettled([client.close(), server.close(), session.close()]);
  }
});

it("keeps an ordinary close result null", async () => {
  const [target] = await createBinarySessionTargets();
  const session = createTestBinarySession(createCacheProvider([]));
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "close-binary-null", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await callOk(client, "open_binary", { path: target });
    expect(
      (await callOk(client, "binary_session")).structuredContent,
    ).toMatchObject({ result: { open: true } });
    const closed = await client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(closed.structuredContent).toEqual({ result: null });
    expect(
      (await callOk(client, "binary_session")).structuredContent,
    ).toMatchObject({ result: { open: false } });
  } finally {
    await Promise.allSettled([client.close(), server.close(), session.close()]);
  }
});

const connected = async (provider: AnalysisProvider) => {
  const targets = await createBinarySessionTargets();
  const session = createTestBinarySession(provider);
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "close-binary-discard-paths", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, arguments_: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: arguments_ })) as CallToolResult;
  return {
    targets,
    call,
    dispose: () =>
      Promise.allSettled([client.close(), server.close(), session.close()]),
  };
};

it("reports active command stops without suggesting a close that would discard edits", async () => {
  const provider = discardingProvider();
  const { targets, call, dispose } = await connected({
    ...provider,
    createClient: (...args) => ({
      ...provider.createClient(...args),
      pendingCommandStops: () => [
        { providerId: "second", unconfirmedStops: 1 },
        { providerId: "first", unconfirmedStops: 2 },
      ],
    }),
  });
  try {
    expect((await call("open_binary", { path: targets[0] })).isError).not.toBe(
      true,
    );
    expect(
      (await call("address_name", { address: "0x1000" })).isError,
    ).not.toBe(true);
    const status = await call("binary_session", {});
    const { result } = toolContract("binary_session").outputSchema.parse(
      status.structuredContent,
    );
    expect(result).toMatchObject({ open: true, cleanup_pending: true });
    expect(result.active_command_cleanup).toEqual({
      providers: [
        { provider_id: "first", unconfirmed_stops: 2 },
        { provider_id: "second", unconfirmed_stops: 1 },
      ],
    });
    expect(result).not.toHaveProperty("cleanup_retry");
    expect((await call("close_binary", {})).isError).not.toBe(true);
  } finally {
    await dispose();
  }
});

it("does not offer a cleanup retry that would discard unsaved edits", async () => {
  const { targets, call, dispose } = await connected(
    discardingProvider(
      new ProviderCleanupError("ghidra", ["/runtime/root"], {
        reason: "checkpoint superseded",
      }),
    ),
  );
  try {
    await call("open_binary", { path: targets[0] });
    await call("address_name", { address: "0x1000" });
    const failed = await call("close_binary", {});
    const { error } = parseMcpToolError(failed);
    expect(error.code).toBe("cleanup_incomplete");
    expect(error.recovery).toBeUndefined();
    const status = await call("binary_session", {});
    expect(status.structuredContent).toMatchObject({
      result: { cleanup_pending: true },
    });
    expect(status.structuredContent).not.toHaveProperty("result.cleanup_retry");
    const released = await call("close_binary", {});
    expect(
      toolContract("close_binary").outputSchema.parse(
        released.structuredContent,
      ).result,
    ).toEqual(discarded);
  } finally {
    await dispose();
  }
});

it("refuses to replace a session whose edits would be released unsaved, until close_binary reports it", async () => {
  const { targets, call, dispose } = await connected(discardingProvider());
  const [first, second] = targets;
  try {
    expect((await call("open_binary", { path: first })).isError).not.toBe(true);
    expect(
      (await call("address_name", { address: "0x1000" })).isError,
    ).not.toBe(true);
    const refused = await call("open_binary", { path: second });
    expect(refused.isError).toBe(true);
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "capability_unavailable",
      remediation: {
        action: expect.stringMatching(/^Call close_binary first/),
      },
    });
    expect(
      (await call("address_name", { address: "0x1000" })).isError,
    ).not.toBe(true);
    const closed = await call("close_binary", {});
    expect(
      toolContract("close_binary").outputSchema.parse(closed.structuredContent)
        .result,
    ).toEqual(discarded);
    expect((await call("open_binary", { path: second })).isError).not.toBe(
      true,
    );
  } finally {
    await dispose();
  }
});

const sessionEdits: EngineCloseReport = {
  session_edits: {
    status: "discarded",
    scope: "session-analysis-database",
    edits: ["annotation", "type"],
  },
};

const sessionEditsProvider = (closedTargets: string[]): AnalysisProvider => {
  const provider = createCacheProvider([]);
  return {
    ...provider,
    createClient: (target, ...args) => {
      const client = provider.createClient(target, ...args);
      let reported = false;
      return {
        ...client,
        unsavedCloseReport: () => (reported ? null : sessionEdits),
        close: () => {
          closedTargets.push(target.path);
          const report = reported ? null : sessionEdits;
          reported = true;
          return Promise.resolve(ok(report));
        },
      };
    },
  };
};

it("reports a close that released session-only edits, after refusing a transition until it did", async () => {
  const closedTargets: string[] = [];
  const { targets, call, dispose } = await connected(
    sessionEditsProvider(closedTargets),
  );
  const [first, second] = targets;
  try {
    expect((await call("open_binary", { path: first })).isError).not.toBe(true);
    expect(
      (await call("address_name", { address: "0x1000" })).isError,
    ).not.toBe(true);
    const refused = await call("open_binary", { path: second });
    expect(refused.isError).toBe(true);
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "capability_unavailable",
      remediation: {
        action: expect.stringMatching(/^Call close_binary first/),
      },
    });
    expect(JSON.stringify(parseMcpToolError(refused).error)).toContain(
      "annotation, type",
    );
    expect(closedTargets).toEqual([]);
    const closed = await call("close_binary", {});
    expect(closedTargets).toEqual([first]);
    expect(
      toolContract("close_binary").outputSchema.parse(closed.structuredContent)
        .result,
    ).toEqual(sessionEdits);
    expect((await call("open_binary", { path: second })).isError).not.toBe(
      true,
    );
  } finally {
    await dispose();
  }
});

it("reports released edits on a close whose process-capture cleanup fails", async () => {
  const { targets, call, dispose } = await connected(discardingProvider());
  const cleanup = vi
    .spyOn(ProcessCaptureResourceScope.prototype, "retryCleanup")
    .mockRejectedValueOnce(new Error("Process cleanup failed"));
  try {
    await call("open_binary", { path: targets[0] });
    await call("address_name", { address: "0x1000" });
    const failed = await call("close_binary", {});
    expect(failed.isError).toBe(true);
    expect(
      parseMcpToolError(failed).error.details?.partial_observation,
    ).toEqual(discarded);
    cleanup.mockRestore();
    const retried = await call("close_binary", {});
    expect(retried.structuredContent).toEqual({ result: null });
  } finally {
    cleanup.mockRestore();
    await dispose();
  }
});

it("reports a GhidraProvider close's discard through its deferred client, on success and on a cleanup failure", async () => {
  const closes = [
    err(
      retainCloseOutcome(
        new ProviderCleanupError("ghidra", ["/runtime/root"], {
          reason: "runtime root removal denied",
        }),
        discarded,
      ),
    ),
    ok(null),
    ok(discarded),
  ];
  const harness = await connectGhidraMcp(
    "close-binary-ghidra-discard",
    undefined,
    {
      close: () => Promise.resolve(closes.shift() ?? ok(null)),
    },
  );
  const call = (name: string, arguments_: Record<string, unknown>) =>
    harness.mcp.callTool({
      name,
      arguments: arguments_,
    }) as Promise<CallToolResult>;
  try {
    expect(
      (await call("address_name", { address: "0x401000" })).isError,
    ).not.toBe(true);
    const failed = await call("close_binary", {});
    expect(failed.isError).toBe(true);
    expect(
      parseMcpToolError(failed).error.details?.partial_observation,
    ).toEqual(discarded);
    expect((await call("close_binary", {})).structuredContent).toEqual({
      result: null,
    });

    await call("open_binary", { path: process.execPath });
    await call("address_name", { address: "0x401000" });
    const closed = await call("close_binary", {});
    expect(
      toolContract("close_binary").outputSchema.parse(closed.structuredContent)
        .result,
    ).toEqual(discarded);
  } finally {
    await harness.close();
  }
});
